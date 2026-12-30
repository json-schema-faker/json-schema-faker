import { describe, test, expect } from "bun:test";
import { resolve } from "path";

const cli = resolve(import.meta.dir, "../../bin/cli.ts");
const schema = JSON.stringify({ type: "integer", minimum: 1, maximum: 1000000 });

async function jsf(...args: string[]): Promise<unknown> {
  const proc = Bun.spawn([process.execPath, cli, "-", "--no-pretty", ...args], {
    stdin: new Blob([schema]),
    stdout: "pipe",
  });
  const output = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return JSON.parse(output);
}

describe("jsf --count", () => {
  test("generates different items without --seed", async () => {
    const items = (await jsf("-c", "3")) as number[];
    expect(new Set(items).size).toBe(3);
    expect(items[0]).toBe((await jsf()) as number);
  });

  test("counts up from --seed 0", async () => {
    const items = await jsf("-c", "3", "--seed", "0");
    expect(items).toEqual([
      await jsf("--seed", "0"),
      await jsf("--seed", "1"),
      await jsf("--seed", "2"),
    ]);
  });
});
