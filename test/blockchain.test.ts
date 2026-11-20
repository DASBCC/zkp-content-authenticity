/** Comprueba el flujo completo con Groth16 real, el registro EVM y los controles de autorización y reutilización. */

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { after, test } from "node:test";
import { connectBlockchain, createRegistrationOperation, deployContracts, checkDeployment, measureVerifierGas, proofArguments, queryContent, queryFile, registerProof } from "../src/blockchain.ts";
import type { ProofArguments, PublicSignals } from "../src/blockchain.ts";
import { signContentAuthorization } from "../src/authorization.mjs";
import { derivePublicKey } from "../src/eddsa.mjs";
import { stringifyCrypto } from "../src/encoding.mjs";
import { calculateContentHash } from "../src/hashing.mjs";
import { privateKeyFromHex } from "../src/key-management.mjs";
import { buildAuthorizedSourcesTree, getSourceProof } from "../src/merkle.mjs";
import { generateNonce } from "../src/protocol.mjs";
import { createProofInputs, ensureZkArtifacts, generateProof } from "../src/zkp.mjs";
import { testSeed } from "./fixtures.mjs";

// Cada ejecución utiliza una cadena aislada; las semillas siguientes son datos públicos de ensayo.
const connection = await connectBlockchain("hardhatMainnet");
const { viem, networkHelpers } = connection;
const publicClient = await viem.getPublicClient();
const [, other] = await viem.getWalletClients();

/**
 * Cierra únicamente la conexión creada para este archivo de pruebas.
 * Entradas. Sin argumentos. Usa la conexión aislada de la suite.
 * Salida. Promesa sin valor. Cierra la conexión.
 */
after(async () => { await connection.close(); });

/**
 * Sustituye una señal pública conservando las coordenadas originales para probar su vinculación criptográfica.
 * Entradas. Tuplas de una prueba, índice de señal y valor BigInt de reemplazo.
 * Salida. Nuevos argumentos Solidity con una señal cambiada.
 */
function changeSignal(args: ProofArguments, index: number, value: bigint): ProofArguments {
  const signals = [...args[3]];
  signals[index] = value;
  return [args[0], args[1], args[2], signals as unknown as PublicSignals];
}

/**
 * Despliega ambos contratos reales y prepara pruebas válidas de distintos contextos sobre una instantánea reutilizable.
 * Entradas. Ningún argumento.
 * Salida. Promesa del entorno de prueba con contratos, wallets, pruebas y operaciones reutilizables.
 */
async function deployFixture() {
  const seed = testSeed();
  const secondSeed = privateKeyFromHex("42".repeat(32));
  const attackerSeed = privateKeyFromHex("43".repeat(32));
  const publicKey = await derivePublicKey(seed);
  const secondKey = await derivePublicKey(secondSeed);
  const sources = [{ sourceId: 1n, publicKey }, { sourceId: 2n, publicKey: secondKey }];
  const tree = await buildAuthorizedSourcesTree(sources);
  const deployment = await deployContracts(connection, tree.root);
  const registry = await viem.getContractAt("ContentRegistry", deployment.registryAddress);
  const verifier = await viem.getContractAt("Groth16Verifier", deployment.verifierAddress);
  const otherRegistry = await viem.deployContract("ContentRegistry", [verifier.address]);
  await otherRegistry.write.setAuthorizedSourcesRoot([tree.root]);
  const hashStart = performance.now();
  const contentHash = await calculateContentHash("samples/prueba.txt");
  const hashingMs = performance.now() - hashStart;
  const operation = await createRegistrationOperation(connection, registry.address, 1n);

  /**
   * Firma una autorización de ensayo y genera su prueba real contra la raíz y el contexto recibidos.
   * Entradas. Huella y opciones de contexto, nonce, fuente, semilla y árbol de prueba.
   * Salida. Promesa de la prueba Groth16 con señales públicas, métricas y datos para Solidity.
   */
  async function prove(hash: bigint, context = operation.context, nonce = generateNonce(), sourceId = 1n, sourceSeed = seed, sourceTree = tree) {
    const authorization = await signContentAuthorization({ contentHash: hash, protocolVersion: 1n, sourceId, nonce, context }, sourceSeed);
    const membership = await getSourceProof(sourceTree, sourceId);
    return generateProof(await createProofInputs(authorization, membership));
  }

  const proof = await prove(contentHash, operation.context, operation.nonce);
  const reused = await prove(contentHash + 1n, operation.context, operation.nonce);
  const attackerTree = await buildAuthorizedSourcesTree([{ sourceId: 3n, publicKey: await derivePublicKey(attackerSeed) }]);
  const unauthorized = await prove(contentHash + 4n, operation.context, generateNonce(), 3n, attackerSeed, attackerTree);
  const args = await proofArguments(proof.proof, proof.publicSignals);
  return { deployment, registry, verifier, otherRegistry, contentHash, hashingMs, tree, sources, prove, proof, reused, unauthorized, args, secondSeed };
}

/**
 * Verifica que un intento rechazado no consuma la autorización ni cree un registro.
 * Entradas. Instancia del registro y argumentos Solidity de la prueba rechazada.
 * Salida. Promesa sin valor. Falla si se guardó el contenido o se consumió el nullifier.
 */
async function assertUnchanged(registry: Awaited<ReturnType<typeof deployFixture>>["registry"], args: ProofArguments) {
  assert.equal((await registry.read.getRecord([args[3][0]])).exists, false);
  assert.equal(await registry.read.usedNullifiers([args[3][3]]), false);
}

/**
 * Ejecuta desde el archivo hasta una transacción confirmada y guarda métricas públicas de esta ejecución local.
 * Entradas. Sin argumentos. Usa el archivo de ejemplo y el fixture desplegado.
 * Salida. Promesa sin valor. Comprueba el registro y escribe las métricas públicas de la ejecución.
 */
test("E2E: archivo, firma, Merkle, Groth16, verificador real, registro y consulta", async () => {
  const fixture = await networkHelpers.loadFixture(deployFixture);
  const { deployment, registry, verifier, proof, args, contentHash } = fixture;
  assert.equal((await checkDeployment(connection, deployment)).valid, true);
  assert.equal(await verifier.read.verifyProof(args), true);
  const measured = await measureVerifierGas(connection, deployment, proof);
  const registration = await registerProof(connection, deployment, proof);
  const receipt = await publicClient.getTransactionReceipt({ hash: registration.transactionHash });
  const events = await registry.getEvents.ContentRegistered({}, { fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber });
  assert.equal(events.length, 1);
  assert.equal(events[0].args.contentHash, contentHash);
  assert.equal(Object.hasOwn(events[0].args, "registrant"), false);
  const query = await queryFile(connection, registry.address, "samples/prueba.txt");
  assert.equal(query.record.exists, true);
  assert.equal(query.record.contentHash, contentHash);
  assert.equal(query.record.protocolVersion, 1n);
  assert.equal(Object.hasOwn(query.record, "registrant"), false);
  assert.equal(query.record.registeredAt, (await publicClient.getBlock({ blockNumber: receipt.blockNumber })).timestamp);
  assert.equal(await registry.read.usedNullifiers([args[3][3]]), true);
  assert.equal((await queryContent(connection, registry.address, contentHash + 999n)).exists, false);
  const manifest = await ensureZkArtifacts();
  const report = { format: "content-authenticity-experiment-v1", runAt: new Date().toISOString(), network: deployment.network,
    chainId: deployment.chainId, ephemeral: true, artifactId: proof.artifactId, setup: manifest.setup,
    metrics: { ...manifest.metrics, hashingMs: fixture.hashingMs, ...proof.metrics, verifierGas: measured.verifierGas,
      verifierGasEstimate: registration.verifierGasEstimate, registrationGas: registration.registrationGas,
      proofAbiBytes: registration.proofAbiBytes, confirmationMs: registration.confirmationMs } };
  await mkdir("metrics/runs", { recursive: true });
  await writeFile("metrics/runs/e2e-local-" + Date.now() + ".json", stringifyCrypto(report) + "\n", { flag: "wx" });
});

/**
 * Comprueba que el contenido registrado no se duplica y que la autorización no puede usarse con otra huella.
 * Entradas. Sin argumentos. Usa las pruebas del fixture con contenido o nullifier repetidos.
 * Salida. Promesa sin valor. Falla si se admite alguno de los duplicados.
 */
test("rechaza contenido duplicado y un nullifier ya consumido para otro contenido", async () => {
  const { registry, proof, reused, args, deployment } = await networkHelpers.loadFixture(deployFixture);
  await registerProof(connection, deployment, proof);
  await viem.assertions.revertWithCustomError(registry.write.register(args), registry, "ContentAlreadyRegistered");
  const reusedArgs = await proofArguments(reused.proof, reused.publicSignals);
  assert.equal(reusedArgs[3][3], args[3][3]);
  await viem.assertions.revertWithCustomError(registry.write.register(reusedArgs), registry, "NullifierAlreadyUsed");
  assert.equal((await registry.read.getRecord([reusedArgs[3][0]])).exists, false);
});

/**
 * Comprueba que la prueba no dependa de la cuenta que la presenta ni del despliegue.
 * Entradas. Sin argumentos. Usa una prueba válida y otra wallet del nodo.
 * Salida. Promesa sin valor. Comprueba el registro y el consumo independiente del nullifier en cada contrato.
 */
test("acepta la misma prueba desde otra cuenta y en otro registro compatible", async () => {
  const { registry, otherRegistry, args, contentHash } = await networkHelpers.loadFixture(deployFixture);
  await registry.write.register(args, { account: other.account });
  const record = await registry.read.getRecord([contentHash]);
  assert.equal(record.exists, true);
  assert.equal(Object.hasOwn(record, "registrant"), false);
  assert.equal(await registry.read.usedNullifiers([args[3][3]]), true);
  assert.equal(await otherRegistry.read.usedNullifiers([args[3][3]]), false);
  await otherRegistry.write.register(args);
  assert.equal((await otherRegistry.read.getRecord([contentHash])).exists, true);
  assert.equal(await otherRegistry.read.usedNullifiers([args[3][3]]), true);
  await viem.assertions.revertWithCustomError(registry.write.register(args), registry, "ContentAlreadyRegistered");
});

/**
 * Comprueba que una fuente que conoce su propia clave y raíz no obtiene autorización del administrador.
 * Entradas. Sin argumentos. Usa una prueba de una fuente externa y una raíz deshabilitada.
 * Salida. Promesa sin valor. Falla si se acepta alguno de los registros.
 */
test("rechaza una prueba válida de una fuente no autorizada y una raíz deshabilitada", async () => {
  const { registry, unauthorized, args } = await networkHelpers.loadFixture(deployFixture);
  const attackerArgs = await proofArguments(unauthorized.proof, unauthorized.publicSignals);
  await viem.assertions.revertWithCustomError(registry.write.register(attackerArgs), registry, "UnauthorizedRoot");
  await viem.assertions.revertWithCustomError(registry.write.register(changeSignal(attackerArgs, 2, args[3][2])), registry, "InvalidProof");
  await assertUnchanged(registry, attackerArgs);
  await registry.write.disableAuthorizedSourcesRoot();
  await viem.assertions.revertWithCustomError(registry.write.register(args), registry, "AuthorizationRootDisabled");
  await assertUnchanged(registry, args);
});

/**
 * Comprueba la versión, el dominio y la vinculación de huella y nullifier sin modificar el estado al fallar.
 * Entradas. Sin argumentos. Usa el fixture y variantes alteradas de una prueba.
 * Salida. Promesa sin valor. Falla si el registro cambia o si se acepta la prueba alterada.
 */
test("rechaza señales públicas y coordenadas alteradas sin consumir estado", async () => {
  const { registry, args } = await networkHelpers.loadFixture(deployFixture);
  await viem.assertions.revertWithCustomError(registry.write.register(changeSignal(args, 1, 2n)), registry, "UnsupportedProtocolVersion");
  await viem.assertions.revertWithCustomError(registry.write.register(changeSignal(args, 4, 0n)), registry, "InvalidProtocolDomain");
  await viem.assertions.revertWithCustomError(registry.write.register(changeSignal(args, 0, args[3][0] + 1n)), registry, "InvalidProof");
  await viem.assertions.revertWithCustomError(registry.write.register(changeSignal(args, 3, args[3][3] + 1n)), registry, "InvalidProof");
  const invalid: ProofArguments = [[0n, 0n], [[0n, 0n], [0n, 0n]], [0n, 0n], args[3]];
  await viem.assertions.revertWithCustomError(registry.write.register(invalid), registry, "InvalidProof");
  await assertUnchanged(registry, args);
});

/**
 * Revoca una fuente, conserva el registro histórico y acepta una fuente restante mediante la nueva raíz.
 * Entradas. Sin argumentos. Usa el fixture y reconstruye el árbol tras revocar una fuente.
 * Salida. Promesa sin valor. Comprueba el rechazo de la raíz anterior, el historial y un nuevo registro.
 */
test("la revocación bloquea la raíz anterior, conserva el historial y permite nuevas pruebas autorizadas", async () => {
  const { registry, deployment, proof, reused, contentHash, sources, prove, secondSeed } = await networkHelpers.loadFixture(deployFixture);
  await registerProof(connection, deployment, proof);
  const historical = await registry.read.getRecord([contentHash]);
  const remainingTree = await buildAuthorizedSourcesTree([sources[1]]);
  await registry.write.setAuthorizedSourcesRoot([remainingTree.root]);
  const oldArgs = await proofArguments(reused.proof, reused.publicSignals);
  await viem.assertions.revertWithCustomError(registry.write.register(oldArgs), registry, "UnauthorizedRoot");
  assert.deepEqual(await registry.read.getRecord([contentHash]), historical);
  assert.equal((await registry.read.getRecord([oldArgs[3][0]])).exists, false);
  const operation = await createRegistrationOperation(connection, registry.address, 2n);
  const newProof = await prove(contentHash + 5n, operation.context, operation.nonce, 2n, secondSeed, remainingTree);
  await registerProof(connection, deployment, newProof);
  assert.equal((await registry.read.getRecord([contentHash + 5n])).exists, true);
});
