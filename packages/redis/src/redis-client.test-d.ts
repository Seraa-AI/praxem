/**
 * Both supported ioredis majors must be accepted where an application hands in
 * its own client. Checked by `tsc --noEmit`; `ioredis5` is a dev-only alias.
 */
import type Redis6 from 'ioredis'
import type Redis5 from 'ioredis5'
import { redis } from './index'

declare const v6: Redis6
declare const v5: Redis5

redis(v6)
redis(v5)
// @ts-expect-error a plain object is not a client
redis({ status: 'ready' })
