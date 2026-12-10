import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { arch, cpus, platform, totalmem } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { BaseError, ContractFunctionRevertedError } from "viem";
import {
  connectBlockchain, createRegistrationOperation, deployContracts, proofArguments, queryContent,
  queryFile, registerProof,
} from "../src/blockchain.ts";
import { signContentAuthorization } from "../src/authorization.mjs";
import { hashContentStream } from "../src/content-hash.mjs";
import { derivePublicKey } from "../src/eddsa.mjs";
import { stringifyCrypto } from "../src/encoding.mjs";
import { calculateContentHash } from "../src/hashing.mjs";
import { generatePrivateKey } from "../src/key-management.mjs";
import { buildAuthorizedSourcesTree, getSourceProof } from "../src/merkle.mjs";
import { createProofInputs, ensureZkArtifacts, generateProof } from "../src/zkp.mjs";

interface MediaFile {
  file: string;
  type: "imagen" | "audio" | "video";
  mime: string;
}

interface CorpusFile extends MediaFile {
  bytes: number;
  sha256: string;
  url: string;
}

const manifestPath = "samples/multimedia-publica.json";
const dataDir = "data";
const cacheDir = path.join(dataDir, "multimedia-publica");
const proofStages = {
  witness: "Construyendo el testigo",
  proving: "Generando la prueba Groth16",
  verifying: "Verificando la prueba fuera de cadena",
};
const mimeByExtension: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".svg": "image/svg+xml",
  ".tif": "image/tiff", ".tiff": "image/tiff", ".heic": "image/heic", ".heif": "image/heif",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac",
  ".flac": "audio/flac", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg",
  ".aif": "audio/aiff", ".aiff": "audio/aiff", ".wma": "audio/x-ms-wma", ".weba": "audio/webm",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".avi": "video/x-msvideo", ".mkv": "video/x-matroska", ".ogv": "video/ogg",
  ".mpeg": "video/mpeg", ".mpg": "video/mpeg", ".wmv": "video/x-ms-wmv", ".3gp": "video/3gpp",
};

function clearProgress() {
  if (process.stdout.isTTY) {
    process.stdout.cursorTo(0);
    process.stdout.clearLine(0);
  }
}

function showProgress(message: string) {
  // Una línea se actualiza en la terminal. Al redirigir la salida, se conserva cada etapa.
  if (!process.stdout.isTTY) {
    console.log(message);
    return;
  }
  clearProgress();
  const width = process.stdout.columns;
  process.stdout.write(width > 1 && message.length >= width ? message.slice(0, width - 2) + "…" : message);
}

async function localMediaFiles(): Promise<MediaFile[]> {
  const entries = await readdir(dataDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  return entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => {
      const mime = mimeByExtension[path.extname(entry.name).toLowerCase()];
      if (!entry.isFile() || !mime) return [];
      const type = mime.startsWith("image/") ? "imagen" : mime.startsWith("audio/") ? "audio" : "video";
      return [{ file: entry.name, type, mime }];
    });
}

async function prepareFile(entry: CorpusFile) {
  const filename = path.join(cacheDir, entry.file);
  const valid = (buffer: Uint8Array) => buffer.byteLength === entry.bytes &&
    createHash("sha256").update(buffer).digest("hex") === entry.sha256;
  const local = await readFile(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (local && valid(local)) return;

  console.log(`[Preparación] Descargando ${entry.file}`);
  const response = await fetch(entry.url, {
    headers: { "User-Agent": "TrazaResearch/1.0 (academic multimedia integrity experiment)" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`No se descargó ${entry.file}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!valid(bytes)) throw new Error(`La descarga de ${entry.file} no coincide con el manifiesto`);
  await writeFile(filename, bytes);
}

async function measureChangedCopy(filename: string, bytes: number) {
  const digest = createHash("sha256");
  async function* changedChunks() {
    let offset = 0;
    for await (const chunk of createReadStream(filename)) {
      // El SHA-256 corresponde al original. Poseidon recibe la copia modificada en memoria.
      digest.update(chunk);
      offset += chunk.length;
      if (offset === bytes) chunk[chunk.length - 1] ^= 1;
      yield chunk;
    }
  }
  const changedHash = await hashContentStream(changedChunks(), BigInt(bytes));
  return { changedHash, sha256: digest.digest("hex") };
}

async function run() {
  const { values } = parseArgs({ options: { limit: { type: "string" }, corpus: { type: "boolean" } } });
  console.log("[Preparación] Seleccionando los archivos del ensayo");
  const localFiles = values.corpus ? [] : await localMediaFiles();
  const local = localFiles.length > 0;
  const rawManifest = local ? undefined : await readFile(manifestPath);
  const corpusFiles: CorpusFile[] = rawManifest ? JSON.parse(rawManifest.toString("utf8")).files : [];
  const files = local ? localFiles : corpusFiles;
  const limit = Number(values.limit ?? files.length);
  assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= files.length,
    `--limit debe ser un entero entre 1 y ${files.length}`);
  const selected = files.slice(0, limit);
  const directory = local ? dataDir : cacheDir;
  console.log(local ? `Archivos locales de ${dataDir}/: ${limit}` : `Archivos de la muestra pública: ${limit}`);
  if (!local) {
    console.log("[Preparación] Comprobando los archivos de la muestra contra el manifiesto");
    await mkdir(cacheDir, { recursive: true });
    for (const entry of corpusFiles.slice(0, limit)) await prepareFile(entry);
  }

  console.log("[Preparación] Comprobando los artefactos de Groth16");
  const artifacts = await ensureZkArtifacts();
  console.log("[Preparación] Iniciando la cadena local de Hardhat");
  const connection = await connectBlockchain("hardhatMainnet");
  const seed = generatePrivateKey();
  try {
    console.log("[Preparación] Autorizando la fuente de prueba y desplegando los contratos");
    const publicKey = await derivePublicKey(seed);
    const tree = await buildAuthorizedSourcesTree([{ sourceId: 1n, publicKey }]);
    const membership = await getSourceProof(tree, 1n);
    const deployment = await deployContracts(connection, tree.root);
    const registry = await connection.viem.getContractAt("ContentRegistry", deployment.registryAddress);

    async function measure(entry: MediaFile | CorpusFile, position: string) {
      const filename = path.join(directory, entry.file);
      const { size: bytes } = await stat(filename);
      assert(bytes > 0, `El archivo ${entry.file} está vacío`);

      // El flujo medido abarca desde la huella inicial hasta la consulta del original.
      let progressMs = 0;
      function stage(status: string) {
        const logStart = performance.now();
        showProgress(`[${position}] ${status} · ${entry.file}`);
        progressMs += performance.now() - logStart;
      }

      const started = performance.now();
      stage("Calculando la huella Poseidon");
      const hashStarted = performance.now();
      const contentHash = await calculateContentHash(filename);
      const hashingMs = performance.now() - hashStarted;

      stage("Firmando la autorización de la fuente");
      const operation = await createRegistrationOperation(connection, deployment.registryAddress, 1n);
      const authorization = await signContentAuthorization({ contentHash, ...operation }, seed);
      const inputs = await createProofInputs(authorization, membership);
      const proof = await generateProof(inputs, {
        onProgress: (step: keyof typeof proofStages) => stage(proofStages[step]),
      });

      stage("Registrando la huella y esperando el recibo");
      const registration = await registerProof(connection, deployment, proof);
      stage("Consultando el registro del archivo original");
      const original = await queryFile(connection, deployment.registryAddress, filename);
      const flowMs = performance.now() - started - progressMs;
      assert(original.record.exists && original.record.contentHash === contentHash &&
        original.contentHash === contentHash, `No se recuperó el registro de ${entry.file}`);

      // Los controles de alteración y duplicado se hacen después de medir el flujo principal.
      stage("Calculando y consultando la huella de la copia modificada");
      const { changedHash, sha256 } = await measureChangedCopy(filename, bytes);
      if ("sha256" in entry) {
        assert.equal(sha256, entry.sha256, `El archivo ${entry.file} cambió respecto al manifiesto`);
      }
      assert.notEqual(changedHash, contentHash);
      assert.equal((await queryContent(connection, deployment.registryAddress, changedHash)).exists, false);

      stage("Simulando un registro duplicado");
      const args = await proofArguments(proof.proof, proof.publicSignals);
      await assert.rejects(registry.simulate.register(args), (error: unknown) => {
        const revert = error instanceof BaseError
          ? error.walk(cause => cause instanceof ContractFunctionRevertedError)
          : error;
        return revert instanceof ContractFunctionRevertedError && revert.data?.errorName === "ContentAlreadyRegistered";
      });

      return {
        file: entry.file, type: entry.type, mime: entry.mime, bytes, sha256,
        hashingMs, flowMs, ...proof.metrics, ...registration, changedHash,
        registrationAccepted: true, originalFound: true, changedAbsent: true, duplicateRejected: true,
      };
    }

    // Revertir el calentamiento permite medir el primer archivo con el registro vacío.
    const snapshot = await connection.networkHelpers.takeSnapshot();
    await measure(selected[0], "Calentamiento");
    clearProgress();
    await snapshot.restore();
    console.log("Calentamiento completado. Inicia la medición.");

    const rows: Awaited<ReturnType<typeof measure>>[] = [];
    for (const entry of selected) {
      const position = `${rows.length + 1}/${limit}`;
      const row = await measure(entry, position);
      rows.push(row);
      clearProgress();
      console.log(`[${position}] ${row.file}  original encontrado  copia ausente  duplicado rechazado`);
      // Cada archivo local parte de un registro vacío, aunque contenga los mismos bytes que otro.
      if (local) await snapshot.restore();
    }

    const dependencyVersion = async (name: string) =>
      JSON.parse(await readFile(path.join("node_modules", name, "package.json"), "utf8")).version;
    const report = {
      ...(rawManifest
        ? {
            format: "traza-multimedia-publica-v1",
            manifest: manifestPath,
            manifestSha256: createHash("sha256").update(rawManifest).digest("hex"),
          }
        : { format: "traza-multimedia-local-v1", directory: dataDir }),
      runAt: new Date().toISOString(),
      environment: {
        platform: platform(), arch: arch(), cpu: cpus()[0]?.model, memoryBytes: totalmem(),
        node: process.version, hardhat: await dependencyVersion("hardhat"), snarkjs: await dependencyVersion("snarkjs"),
      },
      deployment,
      circuit: { constraints: artifacts.metrics.constraints, publicInputs: artifacts.metrics.publicInputs },
      rows,
    };
    const output = path.join("metrics", "runs", `multimedia-${Date.now()}.json`);
    console.log("[Informe] Guardando las mediciones y los resultados por archivo");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, stringifyCrypto(report) + "\n", { flag: "wx" });
    console.log(`\n${rows.length} archivos verificados. Informe: ${output}`);
  } finally {
    clearProgress();
    seed.fill(0);
    await connection.close();
  }
}

await run();
