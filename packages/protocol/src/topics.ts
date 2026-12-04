/**
 * On the wire a topic is an opaque routing key. The protocol deliberately does
 * NOT know about threads, resources or collections — it only carries the string.
 *
 * What a topic *means* is declared by the app (see `@praxem/core/topics`): the
 * runtime derives default identity topics from the resources a plugin declared,
 * and apps add their own typed topic builders for domain-specific scopes.
 * Nothing here should ever parse or construct one.
 */
export type Topic = string
