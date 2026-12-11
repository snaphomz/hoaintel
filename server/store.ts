// A tiny object-store abstraction with conditional writes, plus two implementations.
//
// The whole no-database design rests on one behaviour: a write whose precondition fails must be
// refused and must not land. Rather than scatter S3 calls through the pipeline, everything goes
// through this interface, so the job-state rules can be tested offline against MemoryStore and the
// real one can be exercised against Floci or S3.
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { config } from "./config.js";

/** A write was refused because the object changed, or already existed. */
export class Conflict extends Error {
  constructor(message = "the object changed or already exists") {
    super(message);
    this.name = "Conflict";
  }
}

export interface PutOptions {
  /** Create only: fails with Conflict when the key exists. */
  ifNoneMatch?: "*";
  /** Update only: fails with Conflict when the current ETag differs. */
  ifMatch?: string;
}

export interface Stored<T> {
  value: T;
  etag: string;
}

export interface ObjectStore {
  get<T>(key: string): Promise<Stored<T> | null>;
  /** Returns the new ETag. Throws Conflict when a precondition fails. */
  put(key: string, value: unknown, options?: PutOptions): Promise<string>;
  delete(key: string): Promise<void>;
  /** Binary objects — the buyer PDF — are not JSON. */
  putBytes(key: string, bytes: Uint8Array, contentType: string): Promise<string>;
  getBytes(key: string): Promise<Uint8Array | null>;
  /** Whether the key exists, without transferring it. */
  exists(key: string): Promise<boolean>;
  list(prefix: string): Promise<{ key: string; etag: string }[]>;
}

// ------------------------------------------------------------------- S3

/**
 * The bucket and endpoint come from the environment, never from code. `forcePathStyle` is on when
 * an endpoint override is set, because an emulator serves buckets by path.
 */
export function s3Client(): S3Client {
  const endpoint = process.env.AWS_ENDPOINT_URL;
  return new S3Client({
    region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1",
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  });
}

const isConflict = (error: unknown): boolean => {
  const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate?.name === "PreconditionFailed" ||
    candidate?.name === "ConditionalRequestConflict" ||
    candidate?.$metadata?.httpStatusCode === 412
  );
};

export class S3Store implements ObjectStore {
  constructor(
    private readonly bucket: string = config.s3Bucket,
    private readonly client: S3Client = s3Client(),
  ) {}

  async get<T>(key: string): Promise<Stored<T> | null> {
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const body = await result.Body?.transformToString();
      if (body === undefined) return null;
      return { value: JSON.parse(body) as T, etag: result.ETag ?? "" };
    } catch (error) {
      if ((error as { name?: string }).name === "NoSuchKey") return null;
      throw error;
    }
  }

  async put(key: string, value: unknown, options: PutOptions = {}): Promise<string> {
    try {
      const result = await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: JSON.stringify(value),
          ContentType: "application/json",
          ...(options.ifNoneMatch ? { IfNoneMatch: options.ifNoneMatch } : {}),
          ...(options.ifMatch ? { IfMatch: options.ifMatch } : {}),
        }),
      );
      return result.ETag ?? "";
    } catch (error) {
      if (isConflict(error)) throw new Conflict();
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async putBytes(key: string, bytes: Uint8Array, contentType: string): Promise<string> {
    const result = await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: contentType }),
    );
    return result.ETag ?? "";
  }

  async getBytes(key: string): Promise<Uint8Array | null> {
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const bytes = await result.Body?.transformToByteArray();
      return bytes ?? null;
    } catch (error) {
      if ((error as { name?: string }).name === "NoSuchKey") return null;
      throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if ((error as { name?: string }).name === "NotFound") return false;
      throw error;
    }
  }

  async list(prefix: string): Promise<{ key: string; etag: string }[]> {
    const found: { key: string; etag: string }[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const object of page.Contents ?? []) {
        if (object.Key) found.push({ key: object.Key, etag: object.ETag ?? "" });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return found;
  }
}

// --------------------------------------------------------------- memory

/**
 * The same contract in process memory, with the same ETag rules. Used by the offline tests so the
 * job-state logic is exercised without a network, and by nothing else.
 */
export class MemoryStore implements ObjectStore {
  private objects = new Map<string, { value: unknown; etag: string }>();
  private bytes = new Map<string, Uint8Array>();
  private counter = 0;

  async get<T>(key: string): Promise<Stored<T> | null> {
    const found = this.objects.get(key);
    return found ? { value: structuredClone(found.value) as T, etag: found.etag } : null;
  }

  async put(key: string, value: unknown, options: PutOptions = {}): Promise<string> {
    const current = this.objects.get(key);
    if (options.ifNoneMatch === "*" && current) throw new Conflict("the object already exists");
    if (options.ifMatch !== undefined && current?.etag !== options.ifMatch) {
      throw new Conflict("the object changed");
    }
    const etag = `"${++this.counter}"`;
    this.objects.set(key, { value: structuredClone(value), etag });
    return etag;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
    this.bytes.delete(key);
  }

  async putBytes(key: string, value: Uint8Array, _contentType?: string): Promise<string> {
    this.bytes.set(key, value.slice());
    return `"b${++this.counter}"`;
  }

  async getBytes(key: string): Promise<Uint8Array | null> {
    return this.bytes.get(key)?.slice() ?? null;
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key) || this.bytes.has(key);
  }

  async list(prefix: string): Promise<{ key: string; etag: string }[]> {
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, object]) => ({ key, etag: object.etag }));
  }
}
