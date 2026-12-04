/**
 * Who may call what only the host should: the OAuth return and the watchers.
 *
 * A field on the principal rather than a secret in the input, because the
 * principal comes from the resolver and nothing a client sends can set it. No
 * request is resolved with `channel`; the host adds it when it invokes on a
 * person's behalf.
 */
declare module '@praxem/core' {
  interface Principal {
    channel?: 'host'
  }
}

export {}
