// Server-stored shape: { id, senderId, senderDisplayName, encrypted, iv, timestamp }.
// `text` is set client-side after decryption succeeds; otherwise null.
// `senderDisplayName` is a snapshot of the sender's displayName at
// the moment the message was written — preserved even if the sender
// has since left the room or changed their displayName. Null on rows
// written before the J4 schema migration.
export class Message {
  constructor({ id, senderId, senderDisplayName = null, timestamp, text = null, encrypted = null, iv = null }) {
    this.id = id;
    this.senderId = senderId;
    this.senderDisplayName = senderDisplayName;
    this.timestamp = timestamp;
    this.text = text;
    this.encrypted = encrypted;
    this.iv = iv;
  }
}
