// A .360 the Direct360 page handed to the Helper Agent on the same computer (worker/receive.js), instead of uploading
// it to the cloud: the server's job then names it `local:<upload id>` as its source_url, and render.js reads it from
// D360_LOCAL_UPLOADS rather than downloading it. The cloud only ever gets the stitched master and the preview.
import crypto from 'node:crypto';
import path from 'node:path';

const LOCAL_SOURCE = /^local:([\w-]{1,64})$/;
export const UPLOAD_ID = /^[\w-]{1,64}$/;

/** The upload id of a `local:<id>` source_url, or null for any other source. */
export function localSourceId(sourceUrl) {
  const m = LOCAL_SOURCE.exec(String(sourceUrl ?? ''));
  return m ? m[1] : null;
}

/** Where a handed-over .360 is kept on this computer. */
export function localSourcePath(id, env = process.env) {
  const dir = env.D360_LOCAL_UPLOADS;
  if (!dir) throw new Error('D360_LOCAL_UPLOADS is not set: this worker takes no file handed over on the computer');
  if (!UPLOAD_ID.test(String(id))) throw new Error(`not an upload id: ${JSON.stringify(id)}`);
  return path.join(dir, `${id}.360`);
}

/**
 * The ticket the server gives the page for one upload, so the helper takes only files the paired user's own uploads
 * send: HMAC-SHA256 of the upload id, keyed with the SHA-256 of the helper's token (all the server keeps of it).
 */
export function uploadTicket(token, uploadId) {
  const key = crypto.createHash('sha256').update(String(token)).digest('hex');
  return crypto.createHmac('sha256', key).update(String(uploadId)).digest('hex');
}
