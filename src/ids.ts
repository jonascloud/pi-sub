import { randomInt } from "node:crypto";

// Decimal runs tokenize compactly. The fixed-width random namespace keeps
// references in restored history separate from a new runtime's counter.
export function idSequence(prefix: "t" | "r") {
  const namespace = randomInt(100_000_000_000, 1_000_000_000_000);
  let serial = 0;
  return () => prefix + namespace + String(++serial).padStart(3, "0");
}

export function taskLabel(id: string): string {
  const match = /^t\d{12}(\d+)$/.exec(id);
  return match ? `#${Number(match[1])}` : id.slice(0, 8);
}
