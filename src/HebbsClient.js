// Backwards-compatibility shim.
//
// The SDK was renamed from `HebbsClient` to `StarsClient` as part of the
// 2Stars rebrand. Existing integrations that import from this path keep
// working: every export below is forwarded from StarsClient.js. New
// integrations should import from '@2stars/sdk' (or directly from
// './StarsClient.js') instead.
//
// This shim will be kept for at least 30 days from the rebrand date and
// then removed. Update your imports before then.

import {
  StarsClient,
  Room,
  Peer,
  Message,
  Whiteboard,
  WhiteboardEditor,
  Transcription,
  AIParticipant,
  findWakeCommand,
  isHebbsLike,
  isBareWakeUtterance,
  editDistance,
} from './StarsClient.js';

// One-shot deprecation warning so consumers notice the rename. Guarded
// so it doesn't spam in tight loops or repeat across modules.
if (typeof window !== 'undefined' && !window.__2starsSdkDeprecationWarned) {
  window.__2starsSdkDeprecationWarned = true;
  // eslint-disable-next-line no-console
  console.warn(
    '[2stars sdk] HebbsClient is the legacy name; please update imports to StarsClient from "@2stars/sdk". '
    + 'This compat shim will be removed after the deprecation window.',
  );
}

export const HebbsClient = StarsClient;
export {
  StarsClient,
  Room,
  Peer,
  Message,
  Whiteboard,
  WhiteboardEditor,
  Transcription,
  AIParticipant,
  findWakeCommand,
  isHebbsLike,
  isBareWakeUtterance,
  editDistance,
};
