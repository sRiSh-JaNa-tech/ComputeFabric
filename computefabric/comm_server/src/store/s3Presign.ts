import crypto from 'crypto';

/** Bucket settings from the `CF_S3_*` environment variables. */
export interface S3Config {
  /** Base URL of the service, without the bucket. */
  endpoint: URL;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface PresignedUpload {
  method: 'PUT';
  url: string;
  /** Headers the client has to send. They are part of the signature. */
  headers: Record<string, string>;
  expiresInSec: number;
}

/** How long a URL is valid. A transfer that has started by then may finish later. */
export const PRESIGN_TTL_SEC = 15 * 60;
/** S3 does not take more than 5 GiB in a single PUT. */
export const MAX_S3_PUT_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * Read the settings. Returns `null` if none are set, and throws if they are incomplete
 * or wrong. Messages name the variable and never contain a value.
 */
export function readS3Config(env: NodeJS.ProcessEnv): S3Config | null {
  const get = (name: string) => String(env[name] || '').trim();
  const required = ['CF_S3_BUCKET', 'CF_S3_REGION', 'CF_S3_ACCESS_KEY_ID', 'CF_S3_SECRET_ACCESS_KEY'];
  const missing = required.filter((name) => !get(name));
  if (missing.length === required.length && !get('CF_S3_ENDPOINT')) return null;
  if (missing.length > 0) {
    throw new Error(`missing ${missing.join(', ')}`);
  }

  const region = get('CF_S3_REGION');
  if (!/^[a-z0-9-]+$/i.test(region)) throw new Error('CF_S3_REGION is not a region name');
  const bucket = get('CF_S3_BUCKET');
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(bucket)) throw new Error('CF_S3_BUCKET is not a bucket name');

  let endpoint: URL;
  try {
    endpoint = new URL(get('CF_S3_ENDPOINT') || `https://s3.${region}.amazonaws.com`);
  } catch {
    throw new Error('CF_S3_ENDPOINT is not a URL');
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error('CF_S3_ENDPOINT must start with http:// or https://');
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('CF_S3_ENDPOINT must not contain credentials, a query or a fragment');
  }
  return {
    endpoint,
    bucket,
    region,
    accessKeyId: get('CF_S3_ACCESS_KEY_ID'),
    secretAccessKey: get('CF_S3_SECRET_ACCESS_KEY'),
  };
}

/** Percent-encoding as in RFC 3986. `encodeURIComponent` leaves `!'()*` as they are. */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Sign a request with AWS Signature Version 4 in the query string.
 * `headers` have to be sent exactly as given here. `host` is always signed.
 */
export function presignUrl(
  config: Pick<S3Config, 'region' | 'accessKeyId' | 'secretAccessKey'>,
  request: {
    method: 'GET' | 'PUT';
    origin: URL;
    /** Path segments, not encoded. */
    path: string[];
    headers?: Record<string, string>;
    expiresInSec: number;
    now: Date;
  }
): string {
  const timestamp = request.now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${config.region}/s3/aws4_request`;

  const headers: Array<[string, string]> = Object.entries(request.headers || {}).map(
    ([name, value]) => [name.toLowerCase(), value.trim()]
  );
  headers.push(['host', request.origin.host]);
  headers.sort(([a], [b]) => (a < b ? -1 : 1));
  const signedHeaders = headers.map(([name]) => name).join(';');

  // Already in the order SigV4 asks for, which is by encoded name.
  const parameters: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${config.accessKeyId}/${scope}`],
    ['X-Amz-Date', timestamp],
    ['X-Amz-Expires', String(request.expiresInSec)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  const query = parameters
    .map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`)
    .join('&');

  const path = `/${request.path.map(encodeRfc3986).join('/')}`;
  const canonicalRequest = [
    request.method,
    path,
    query,
    ...headers.map(([name, value]) => `${name}:${value}`),
    '',
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    timestamp,
    scope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const hmac = (key: crypto.BinaryLike, data: string) =>
    crypto.createHmac('sha256', key).update(data).digest();
  let key = hmac(`AWS4${config.secretAccessKey}`, date);
  for (const part of [config.region, 's3', 'aws4_request']) key = hmac(key, part);
  const signature = hmac(key, stringToSign).toString('hex');
  return `${request.origin.origin}${path}?${query}&X-Amz-Signature=${signature}`;
}

/** Signs transfers of blobs, which are stored under their SHA-256. */
export class S3Presigner {
  constructor(private readonly config: S3Config) {}

  private objectPath(sha256: string): string[] {
    // An endpoint may have a path of its own, for example behind a proxy.
    const base = this.config.endpoint.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    return [...base, this.config.bucket, sha256];
  }

  /** The bucket only takes a body with this size and this hash. */
  upload(sha256: string, sizeBytes: number, now = new Date()): PresignedUpload {
    const headers = {
      'content-length': String(sizeBytes),
      'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'),
    };
    const url = presignUrl(this.config, {
      method: 'PUT',
      origin: this.config.endpoint,
      path: this.objectPath(sha256),
      headers,
      expiresInSec: PRESIGN_TTL_SEC,
      now,
    });
    return { method: 'PUT', url, headers, expiresInSec: PRESIGN_TTL_SEC };
  }

  downloadUrl(sha256: string, now = new Date()): string {
    return presignUrl(this.config, {
      method: 'GET',
      origin: this.config.endpoint,
      path: this.objectPath(sha256),
      expiresInSec: PRESIGN_TTL_SEC,
      now,
    });
  }
}

/** The presigner for this process, or `null` to keep all blobs on the local disk. */
export function createS3Presigner(env: NodeJS.ProcessEnv): S3Presigner | null {
  try {
    const config = readS3Config(env);
    if (!config) return null;
    console.log('[Blobs] S3 storage is on. New blobs go to the bucket through presigned URLs.');
    return new S3Presigner(config);
  } catch (err: any) {
    console.error(`[Blobs] S3 storage is off, using the local disk: ${err.message}`);
    return null;
  }
}
