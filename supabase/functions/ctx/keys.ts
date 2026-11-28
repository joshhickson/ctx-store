// The door's keys: the SHA-256 hash of each agent's key, never the key (keep the keys in a folder outside git).
// They live here, deployed with the door, so no database user can read even the hashes. To add a key, run
// scripts/make_key.mjs and paste the line it prints into KEYS; to revoke one, set revoked: true (or remove it);
// then redeploy. This public copy ships with no keys: until you add one, the door refuses every call.
export interface DoorKey {
  label: string;
  hash: string;
  lane_role: string;
  revoked?: boolean;
}

export const KEYS: DoorKey[] = [
  // { label: 'laptop', hash: '<sha-256 hex printed by scripts/make_key.mjs>', lane_role: 'ctx_claude_code' },
];
