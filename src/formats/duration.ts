import type { Random } from "../types.js";

export function generateDuration(random: Random): string {
  const hasTime = random.bool();
  const hasDate = !hasTime || random.bool();

  const date = hasDate ? consecutiveUnits(random, [["Y", 100], ["M", 12], ["D", 30]]) : "";
  const time = hasTime ? "T" + consecutiveUnits(random, [["H", 23], ["M", 59], ["S", 59]]) : "";

  return `P${date}${time}`;
}

// RFC 3339 doesn't allow gaps, e.g. P1Y2D
function consecutiveUnits(random: Random, units: [unit: string, max: number][]): string {
  const first = random.int(0, units.length - 1);
  const last = random.int(first, units.length - 1);
  return units
    .slice(first, last + 1)
    .map(([unit, max]) => `${random.int(0, max)}${unit}`)
    .join("");
}
