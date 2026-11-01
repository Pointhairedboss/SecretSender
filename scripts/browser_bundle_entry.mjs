import {
  MlKem768,
  MlKem512,
  MlKem1024,
  MlKemError,
  createMlKem768,
  createMlKem512,
  createMlKem1024,
} from 'mlkem';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import QRCodeCore from 'qrcode/lib/core/qrcode.js';

const SERVICE_PUBLIC_KEY_MLDSA44_B64 =
  'b/PZgJYkdUHwJR0atxQ3Y5T7+rDwduRkNvjWG+rforWt7ZXCneaBl8PMboHL4RXhuRseHUPyK2ojx1ICxsv9e/qTAmDmrgh3r14dEiNURvOwOmnMJ15xfrF1757kCB1yTSFzqFMnWVoIQaiiZ+LgtObgiih2RffwsWgLGGI1RRakvmwPv3WzBjl6pP59JWOlI4HxSxPLhCtrEbhYgjrafPPNHr+BlpjlHa6V0/FXO8O+vsMcQ4bfg8WD4JqLYg6dn8XZnXWCOZwk0MQqd7lZvMJVx6yUdJHbNbekNr2MOahGi5Zi1ooI1HWXX5BBA9LNSC8MLGuPpHlXkJFkm/TLwOtDgUGNBBaPEH6n1xUQ/jhjSqQM39Rh8EuLdRq8Z1SxpRuizgpkvG3DACGZDU3N19Id0O2wS6S506jaHZmGT7IINx2eNm2SGmCp+25XqZ9CX4yk9oHUO/N11J99qYMSlPfjsGZGOmlDXYfwxG2n9FQtQ7FOdtd1pXNUnQkU2NrgRZZYBjRdkwBIWzmY+Tv+oavixSrncN5e6QZOfK+Bth2eAHoKeS8kzQY3ewmW+j4Nsv6Yc97qCCabSqQicGBE9DJl9Chcg0iIoAp4j2KRMqCiTPLUnufcsW28lG3evjDp8ytAKDyOCK5hEg0vPOAEvdCRclPJqmygMLZZYyHJvuNiE5NO16rkbQSICD1Y3ttYro489o2eHTUvX1ecIIxy5Cc0oAnFKl1X/BGZpzp6rifA0zigdV/ZJdpY/xg/N3EykSnrGf6NuLGP/4fvTLregoiKPmcgiS/whBmn3YjxcLsJPUs9xwups31paQdwpl+mOtP4czSuvce9nu4vOqhjZxu9ik9ILTX9Ef2qqW/PDkMjT3jFqRvmm+XHhzYOneaWzeDqSmCsoG17qFyCxAjddjHWc+juy9R/5R7YQ8z0i6Z5BbTiP3BgYZzaEDTD3K6rN9xBMAwSotciQ6a/dvFbUIPcqX6jub8prUoe17wVdAfJ/h8xkdOhwwKvqcyMJ8cOMH4NUOBjZXeb5hHAx0i5We1T/qyrPzipz4qr//mTWaHjcUPTUfHqecm/PNUchIAG6LmOVgYU8HvkH/RvbPZVIEOXWtwHyAV1kAt2XJ6ne6acfXaVrmaeLr+wTxwkKml6Lj5ouTli9ExryZ9PwECw6cH/QOQEHudJtm+SuKUasLk4acLn3pTyX7vqpjyM0vO4hgnTtv8fxpNZ05G13L/iPYw1Dh/GxOhyOWBQRcMGkSYSEEYtD9rfq9myiXaCucNY9CCwIpPO++FE2auu5IkFZUPmzhebfVf5R8F+EY9AvwApb3+i3HItIcMRJ84wcOsNI8Ge1bKSoNl7VWWQmo8gO5jwd04OFIQvbH2zO1RaGJpLAIOLVAYCfdGTGg/ZrFXpX3k6xk//T+vBJlW4DBvXFpMOpXlOt+ain9fYeyYqnxtC1IzLmkj0E1T3g+xNVo++cOSrsidZagfa5DD1QmrZ+c0I90sFc9z0OCznaI/43ijg9hAdj3TzOpS6SnpsgLU2+BMadsuKO1szaPjDd6edHgdcIuheWBHZ++wfBJGfojoGL+Qbsm3KBTPKxW5VqB/MDKctiS4fQRpjPkUjMorVVVuxAfGHk4F2bV723ou2ek3HDFjQrisjzYjYuoO81sUaWQfpBqC6JkDqYcLg1RATvuA2NoYdukbw88mJQbD9Lq7i732xtyBRk2bgXtz3APnSEYWacZneqxT7/Qr8d9dWyQ==';

const TRUSTED_RELEASE_KEYS = Object.freeze({
  'mldsa44-release-2026-01': SERVICE_PUBLIC_KEY_MLDSA44_B64,
});

const qrCore =
  QRCodeCore && typeof QRCodeCore.create === 'function'
    ? QRCodeCore
    : QRCodeCore && QRCodeCore.default && typeof QRCodeCore.default.create === 'function'
      ? QRCodeCore.default
      : null;

function createQrMatrix(text, opts = {}) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('createQrMatrix requires a non-empty string');
  }
  if (!qrCore) {
    throw new Error('ISO/IEC 18004 QR encoder core unavailable');
  }
  const qr = qrCore.create(text, {
    errorCorrectionLevel: (opts && opts.errorCorrectionLevel) || 'M',
    ...opts,
  });
  return {
    size: qr.modules.size,
    data: Array.from(qr.modules.data),
  };
}

function resolveReleasePubKeyB64(keyId) {
  const resolved = keyId || 'mldsa44-release-2026-01';
  if (
    resolved === 'mldsa44-release-2026-01' &&
    typeof location !== 'undefined' &&
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost') &&
    typeof globalThis !== 'undefined' &&
    typeof globalThis.__BITBOP_LOOPBACK_TEST_PUBKEY_B64 === 'string' &&
    globalThis.__BITBOP_LOOPBACK_TEST_PUBKEY_B64.trim().length > 0
  ) {
    return globalThis.__BITBOP_LOOPBACK_TEST_PUBKEY_B64.trim();
  }
  return Object.prototype.hasOwnProperty.call(TRUSTED_RELEASE_KEYS, resolved)
    ? TRUSTED_RELEASE_KEYS[resolved]
    : null;
}

function b64ToBytes(b64) {
  if (typeof b64 !== 'string' || b64.trim().length === 0) return new Uint8Array(0);
  try {
    const clean = b64.trim();
    const bin =
      typeof atob === 'function'
        ? atob(clean)
        : Buffer.from(clean, 'base64').toString('binary');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch (_) {
    return new Uint8Array(0);
  }
}

function hexToBytesLocal(hex) {
  if (typeof hex !== 'string') return new Uint8Array(0);
  const clean = hex.replace(/^mldsa44:/i, '').trim();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function verifyMlDsa44Raw(sigBytes, msgBytes, pubBytes) {
  if (
    !(sigBytes instanceof Uint8Array) ||
    !(msgBytes instanceof Uint8Array) ||
    !(pubBytes instanceof Uint8Array) ||
    sigBytes.length === 0 ||
    pubBytes.length === 0
  ) {
    return false;
  }
  try {
    return Boolean(ml_dsa44.verify(sigBytes, msgBytes, pubBytes));
  } catch (_) {
    return false;
  }
}

function verifyMlDsa44Signature(payloadStrOrBytes, signatureHex, keyId) {
  const pubB64 = resolveReleasePubKeyB64(keyId);
  if (!pubB64) return false;
  const pubBytes = b64ToBytes(pubB64);
  const sigBytes = hexToBytesLocal(signatureHex);
  if (pubBytes.length === 0 || sigBytes.length === 0) return false;
  const msgBytes =
    typeof payloadStrOrBytes === 'string'
      ? new TextEncoder().encode(payloadStrOrBytes)
      : payloadStrOrBytes;
  return verifyMlDsa44Raw(sigBytes, msgBytes, pubBytes);
}

function verifyReceiptSignature(receipt) {
  if (!receipt || typeof receipt !== 'object') return false;

  const ev = receipt.evidence_receipt || (receipt.receipt_version === 2 ? receipt : null);

  if (receipt.delivery_version === 2) {
    if (!ev || typeof ev !== 'object') return false;
    if (typeof receipt.delivery_signature !== 'string' || receipt.delivery_signature.trim().length === 0) {
      return false;
    }
    if (receipt.delivery_signature_scheme && receipt.delivery_signature_scheme !== 'ml-dsa-44') {
      return false;
    }
  }

  if (ev) {
    if (ev.signature_scheme && ev.signature_scheme !== 'ml-dsa-44') return false;
    const keyId = ev.key_id || 'mldsa44-release-2026-01';
    if (!resolveReleasePubKeyB64(keyId)) return false;
    const evSig = ev.signature;
    if (typeof evSig !== 'string' || evSig.trim().length === 0) return false;
    const evCopy = Object.assign({}, ev);
    delete evCopy.signature;
    if (!verifyMlDsa44Signature(JSON.stringify(evCopy), evSig, keyId)) return false;

    if (receipt.delivery_version === 2) {
      const delKeyId = receipt.key_id || keyId;
      const delPayload = JSON.stringify({
        delivery_version: receipt.delivery_version,
        escrow_id: receipt.escrow_id,
        escrow_profile: receipt.escrow_profile,
        claim_id: receipt.claim_id,
        cipher: receipt.cipher,
        sealed_envelope: receipt.sealed_envelope || null,
        evidence_receipt_signature: ev.signature,
      });
      if (!verifyMlDsa44Signature(delPayload, receipt.delivery_signature, delKeyId)) {
        return false;
      }
    }

    if (ev !== receipt && typeof receipt.signature === 'string' && receipt.signature.trim().length > 0) {
      const outerScheme = receipt.signature_scheme || 'ml-dsa-44';
      if (outerScheme !== 'ml-dsa-44') return false;
      const outerKeyId = receipt.key_id || keyId;
      const outerCopy = Object.assign({}, receipt);
      delete outerCopy.signature;
      delete outerCopy.disclosed_entropy_hex;
      delete outerCopy.entropy_hex;
      delete outerCopy.unsealed_bytes;
      delete outerCopy.unsealed_text;
      if (!verifyMlDsa44Signature(JSON.stringify(outerCopy), receipt.signature, outerKeyId)) {
        return false;
      }
    }

    return true;
  }

  const sig = receipt.signature || (receipt.attestation && receipt.attestation.signature);
  if (typeof sig !== 'string' || sig.trim().length === 0) return false;
  const scheme =
    receipt.signature_scheme ||
    (receipt.attestation && receipt.attestation.signature_scheme) ||
    'ml-dsa-44';
  if (scheme !== 'ml-dsa-44') return false;
  const keyId = receipt.key_id || 'mldsa44-release-2026-01';
  if (!resolveReleasePubKeyB64(keyId)) return false;
  const copy = Object.assign({}, receipt);
  delete copy.signature;
  delete copy.disclosed_entropy_hex;
  return verifyMlDsa44Signature(JSON.stringify(copy), sig, keyId);
}

const BitBopMlKem = Object.freeze({
  MlKem768,
  MlKem512,
  MlKem1024,
  MlKemError,
  createMlKem768,
  createMlKem512,
  createMlKem1024,
  ml_dsa44: Object.freeze({
    verify: verifyMlDsa44Raw,
  }),
  createQrMatrix,
  SERVICE_PUBLIC_KEY_MLDSA44_B64,
  TRUSTED_RELEASE_KEYS,
  verifyMlDsa44Signature,
  verifyReceiptSignature,
});

if (typeof window !== 'undefined') window.BitBopMlKem = BitBopMlKem;
if (typeof globalThis !== 'undefined') globalThis.BitBopMlKem = BitBopMlKem;

export default BitBopMlKem;
