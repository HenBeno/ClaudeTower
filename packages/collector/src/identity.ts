import * as crypto from 'node:crypto';

const NONCE = /^[a-f0-9]{16,64}$/;

export function healthNonce(value: string | null): string | undefined {
  return value && NONCE.test(value) ? value : undefined;
}

/** HMAC proof that the listener holds the collector token. The token itself never travels in this response. */
export function healthProof(token: string, nonce: string): string {
  return crypto.createHmac('sha256', token).update(nonce).digest('hex');
}
