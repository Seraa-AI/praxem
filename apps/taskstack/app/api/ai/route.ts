import { runtime } from '@/server/runtime'

/** One endpoint for the whole app: GET returns the action manifest, POST calls an action. */
export const GET = (request: Request) => runtime.handleRequest(request)
export const POST = (request: Request) => runtime.handleRequest(request)
