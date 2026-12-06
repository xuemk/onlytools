import { OAuthTokenPayload } from "../types";

export type ProtoValue = number | Buffer;
export type ProtoFieldMap = Map<number, ProtoValue[]>;

/**
 * Minimal zero-dependency protobuf wire reader (shared for SQLite gen_metadata & USS payloads).
 */
export function parseProtoFields(bytes: Uint8Array | Buffer | null | undefined): ProtoFieldMap {
  const data = bytes ? Buffer.from(bytes) : Buffer.alloc(0);
  const result: ProtoFieldMap = new Map();
  let offset = 0;

  const readVarintBigInt = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return value;
      }
    }
    throw new Error("Invalid protobuf varint");
  };

  while (offset < data.length) {
    const key = Number(readVarintBigInt());
    const fieldNumber = key >>> 3;
    const wireType = key & 7;
    if (!fieldNumber) {
      throw new Error("Invalid protobuf field number");
    }

    let value: ProtoValue;
    if (wireType === 0) {
      value = Number(BigInt.asIntN(64, readVarintBigInt()));
    } else if (wireType === 1 || wireType === 2 || wireType === 5) {
      const length = wireType === 2 ? Number(readVarintBigInt()) : wireType === 1 ? 8 : 4;
      if (length < 0 || offset + length > data.length) {
        throw new Error("Truncated protobuf field");
      }
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }

    const list = result.get(fieldNumber);
    if (list) {
      list.push(value);
    } else {
      result.set(fieldNumber, [value]);
    }
  }

  return result;
}

export function firstField(map: ProtoFieldMap, fieldNumber: number): ProtoValue | undefined {
  return map.get(fieldNumber)?.[0];
}

export function firstNumber(map: ProtoFieldMap, fieldNumber: number, fallback = 0): number {
  const val = firstField(map, fieldNumber);
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

export function firstBuffer(map: ProtoFieldMap, fieldNumber: number): Buffer | undefined {
  const val = firstField(map, fieldNumber);
  return Buffer.isBuffer(val) ? val : undefined;
}

export function nestedFields(map: ProtoFieldMap, fieldNumber: number): ProtoFieldMap {
  const buf = firstBuffer(map, fieldNumber);
  return buf ? parseProtoFields(buf) : new Map();
}

export function firstString(map: ProtoFieldMap, fieldNumber: number): string {
  const buf = firstBuffer(map, fieldNumber);
  return buf ? buf.toString("utf8") : "";
}

export function protoMilliseconds(val: ProtoValue | undefined): number | null {
  if (!Buffer.isBuffer(val) || val.length === 0) {
    return null;
  }
  try {
    const map = parseProtoFields(val);
    const seconds = firstNumber(map, 1, 0);
    const nanos = firstNumber(map, 2, 0);
    return seconds * 1000 + nanos / 1e6;
  } catch {
    return null;
  }
}

export function encodeVarint(value: number | bigint): Buffer {
  let n = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  if (n < 0n) {
    n = BigInt.asUintN(64, n);
  }
  const bytes: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) {
      byte |= 0x80;
    }
    bytes.push(byte);
  } while (n > 0n);
  return Buffer.from(bytes);
}

export function encodeProtoVarintField(fieldNumber: number, value: number | bigint): Buffer {
  const tag = encodeVarint((fieldNumber << 3) | 0);
  return Buffer.concat([tag, encodeVarint(value)]);
}

export function encodeProtoBytesField(fieldNumber: number, payload: Buffer): Buffer {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  return Buffer.concat([tag, encodeVarint(payload.length), payload]);
}

export function encodeProtoStringField(fieldNumber: number, value: string): Buffer {
  return encodeProtoBytesField(fieldNumber, Buffer.from(value, "utf8"));
}

/**
 * Encodes a minimal USS update frame (`exa.unified_state_sync_pb.UpdateRequest`)
 * for topic `uss-userStatus` -> key `userStatusSentinelKey`.
 */
export function buildUserStatusSummaryUssPayload(name: string, email: string): string {
  const userStatus = Buffer.concat([
    encodeProtoVarintField(2, 1),
    encodeProtoStringField(3, name),
    encodeProtoStringField(7, email)
  ]);
  return buildRawUserStatusUssPayload(userStatus);
}

/**
 * Wraps raw `UserStatus` proto bytes into a base64 `UpdateRequest` for `pushSerializedUpdateIPC`.
 */
export function buildRawUserStatusUssPayload(userStatusBytes: Buffer): string {
  const row = encodeProtoStringField(1, userStatusBytes.toString("base64"));
  const appliedUpdate = Buffer.concat([
    encodeProtoStringField(1, "userStatusSentinelKey"),
    encodeProtoBytesField(2, row)
  ]);
  const updateRequest = Buffer.concat([
    encodeProtoStringField(1, "uss-userStatus"),
    encodeProtoBytesField(5, appliedUpdate)
  ]);
  return updateRequest.toString("base64");
}

/**
 * Fallback serialized update payload for `uss-oauth` -> `oauthTokenInfoSentinelKey`
 * if `OAuthPreferences.setOAuthTokenInfo` is unavailable.
 */
export function buildOAuthTokenUssPayload(tokenInfo: OAuthTokenPayload): string {
  const timestamp = encodeProtoVarintField(1, Math.floor(tokenInfo.expiryDateSeconds));
  const oauthParts = [
    encodeProtoStringField(1, tokenInfo.accessToken),
    encodeProtoStringField(2, tokenInfo.tokenType),
    encodeProtoStringField(3, tokenInfo.refreshToken),
    encodeProtoBytesField(4, timestamp)
  ];
  if (tokenInfo.isGcpTos) {
    oauthParts.push(encodeProtoVarintField(5, 1));
  }
  const oauthInfo = Buffer.concat(oauthParts);
  const row = encodeProtoStringField(1, oauthInfo.toString("base64"));
  const appliedUpdate = Buffer.concat([
    encodeProtoStringField(1, "oauthTokenInfoSentinelKey"),
    encodeProtoBytesField(2, row)
  ]);
  return Buffer.concat([
    encodeProtoStringField(1, "uss-oauth"),
    encodeProtoBytesField(5, appliedUpdate)
  ]).toString("base64");
}
