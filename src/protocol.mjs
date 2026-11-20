/** Centraliza los parámetros del protocolo ZKP, las señales públicas y el identificador de autorización consumida. */

import { randomBytes } from "node:crypto";
import { PROTOCOL_DOMAIN } from "./authorization.mjs";
import { bytesToBigIntBE, exactKeys, parseField } from "./encoding.mjs";
import { poseidonHash } from "./poseidon.mjs";

export { PROTOCOL_DOMAIN };
// Cada cambio de versión o profundidad exige recompilar y realizar un nuevo setup del circuito.
export const PROTOCOL_VERSION = 1n;
export const MERKLE_DEPTH = 8;
// Una semilla de 31 bytes aporta 248 bits y siempre cabe en el campo de Poseidon.
export const NONCE_BITS = 248;
export const NONCE_LIMIT = 1n << BigInt(NONCE_BITS);
// El orden coincide con las declaraciones del circuito y los índices del contrato Registry.
export const PUBLIC_SIGNAL_NAMES = Object.freeze([
  "contentHash", "protocolVersion", "authorizedSourcesRoot", "nullifier",
  "protocolDomain",
]);

/**
 * Valida un número de un solo uso no nulo y menor que 2^248.
 * Entradas. Nonce candidato como BigInt o texto decimal.
 * Salida. Nonce validado como BigInt.
 */
export function validateNonce(value) {
  const nonce = parseField(value, "nonce", NONCE_LIMIT);
  if (nonce === 0n) throw new RangeError("nonce debe ser distinto de cero");
  return nonce;
}

/**
 * Genera un número de un solo uso con 248 bits aleatorios sin utilizar la clave de la fuente o de la billetera.
 * Entradas. Ningún argumento.
 * Salida. Nonce aleatorio no nulo como BigInt.
 */
export function generateNonce() {
  let nonce = 0n;
  while (nonce === 0n) nonce = bytesToBigIntBE(randomBytes(NONCE_BITS / 8));
  return nonce;
}

/**
 * Calcula Poseidon(sourceId, nonce, protocolVersion) para impedir el uso repetido en cada registro.
 * Entradas. Objeto con fuente, nonce y versión del protocolo.
 * Salida. Promesa del nullifier Poseidon como BigInt.
 */
export async function calculateNullifier(input) {
  exactKeys(input, ["sourceId", "nonce", "protocolVersion"], "nullifier input");
  const sourceId = parseField(input.sourceId, "sourceId");
  if (sourceId === 0n) throw new RangeError("sourceId debe ser positivo");
  return poseidonHash([
    sourceId, validateNonce(input.nonce), parseField(input.protocolVersion, "protocolVersion"),
  ]);
}

/**
 * Construye las cinco señales públicas en orden canónico, sin incorporar datos privados de la fuente.
 * Entradas. Objeto con los valores de las cinco señales públicas del protocolo.
 * Salida. Arreglo de cinco cadenas decimales en el orden que espera Circom y Solidity.
 */
export function publicSignalsFromInput(input) {
  if (parseField(input.protocolVersion, "protocolVersion") !== PROTOCOL_VERSION ||
      parseField(input.protocolDomain, "protocolDomain") !== PROTOCOL_DOMAIN) throw new RangeError("Versión o dominio de protocolo no admitidos");
  return PUBLIC_SIGNAL_NAMES.map(/* Recupera una señal pública y conserva su representación decimal exacta. Entradas. Nombre de una señal pública del protocolo. Salida. Cadena decimal con el valor validado. */ (name) => {
    const value = parseField(input[name], name);
    return value.toString();
  });
}
