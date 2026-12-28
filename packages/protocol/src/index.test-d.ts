// Through the package's entries, so an export dropped from either fails here.
import {
  MAX_BIGINT_DIGITS,
  MAX_DEPTH,
  SerializationError,
  assertValue,
  canonicalize,
  valueCodec,
  type Codec,
  type DecodeOptions,
  type EncodedValue,
  type ValuePathSegment,
  type ValueTag,
} from './index'
import {
  hostilePayloads,
  rejectedValues,
  sameValue,
  supportedValues,
  type HostilePayloadCase,
  type RejectedValueCase,
  type SupportedValueCase,
} from './testing'

const codec: Codec = valueCodec
const options: DecodeOptions = { maxBytes: 1_024 }
const decoded: unknown = codec.decode(codec.encode({ at: new Date() }), options)
// @ts-expect-error what decode returns is unknown until checked
const notAString: string = decoded
void notAString

const key: string = canonicalize({ id: 1n })
const checked: void = assertValue(key)
const limits: number[] = [MAX_DEPTH, MAX_BIGINT_DIGITS]
const where: string | undefined = new SerializationError('Unsupported value').path

const segment: ValuePathSegment = 0
const tag: ValueTag = 'Date'
// @ts-expect-error a tag outside the model
const map: ValueTag = 'Map'
const encoded: EncodedValue = {
  json: '1970-01-01T00:00:00.000Z',
  meta: { values: [[[segment], tag]] },
}

const supported: readonly SupportedValueCase[] = supportedValues
const rejected: readonly RejectedValueCase[] = rejectedValues
const hostile: readonly HostilePayloadCase[] = hostilePayloads
const same: boolean = sameValue(supported[0]?.value(), rejected[0]?.value())

void [checked, limits, where, map, encoded, hostile, same]
