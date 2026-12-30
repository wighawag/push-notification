// What POST /push holds a message to, whatever sends it. They are here, not in the
// library's hands: its own builder pads every body to 4096 bytes and reads a TTL of 0 as 60.

/**
 * The largest encrypted message sent to a push service, in bytes. Push services take 4096
 * (RFC 8291, section 4), but a gateway to Apple's own service carries the encrypted message
 * in base64 inside a 4096-byte JSON payload, where at most about 2,900 fit.
 */
export const MAX_ENCRYPTED_BYTES = 2900;

/** What `aes128gcm` adds: the 86-byte header (RFC 8291, section 4), the padding delimiter and the 16-byte tag. */
export const ENCRYPTION_OVERHEAD_BYTES = 86 + 1 + 16;

/** The largest message `/push` takes: its JSON in UTF-8, in bytes. */
export const MAX_MESSAGE_BYTES = MAX_ENCRYPTED_BYTES - ENCRYPTION_OVERHEAD_BYTES;

/**
 * How long one send may take: about 0.2 seconds is usual. Below the 10 seconds the trigger
 * service gives /push, so the caller gets its answer even when a push service hangs.
 * On Cloudflare the wait for one of a request's 6 connections counts too: a device behind six
 * that hang fails with them, and is retried.
 */
export const SEND_TIMEOUT_MS = 5000;

/** How long a push service keeps a message for a device it cannot reach, unless the sender says: one day. */
export const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

/** The longest `ttl` a sender may ask: four weeks, the longest Google documents for its push service (Chrome's). */
export const MAX_TTL_SECONDS = 28 * 24 * 60 * 60;
