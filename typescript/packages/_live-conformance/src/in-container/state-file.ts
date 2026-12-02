import {
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

export type StateFileInput =
  | { readonly operation: "read" | "inspect"; readonly path: string }
  | {
      readonly operation: "write" | "publish";
      readonly path: string;
      readonly contents: string;
    }
  | { readonly operation: "remove" | "clear"; readonly path: string };

export async function main(
  input: StateFileInput,
  write: (text: string) => void = (text) => {
    process.stdout.write(text);
  },
): Promise<void> {
  if (input.operation === "read" || input.operation === "inspect") {
    const contents = await readFile(input.path, "utf8");
    write(
      input.operation === "read"
        ? contents
        : JSON.stringify({
            contents,
            mode: (await stat(input.path)).mode & 0o777,
          }),
    );
  } else if (input.operation === "write" || input.operation === "publish") {
    const path =
      input.operation === "publish" ? `${input.path}.next` : input.path;
    await writeFile(path, input.contents, { mode: 0o600 });
    if (input.operation === "publish") await rename(path, input.path);
  } else if (input.operation === "remove") {
    await rm(input.path, { recursive: true, force: true });
  } else {
    for (const name of await readdir(input.path))
      await rm(join(input.path, name), { recursive: true, force: true });
  }
}
