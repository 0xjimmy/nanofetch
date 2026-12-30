import { readdirSync, readFileSync, writeFileSync } from "node:fs";

// TypeScript rewrites relative extensions in JavaScript only.
for (const name of readdirSync("dist")) {
  if (!name.endsWith(".d.ts")) continue;
  const path = "dist/" + name;
  writeFileSync(path, readFileSync(path, "utf8").replace(/"(\.\/[^"]+)\.ts"/g, '"$1.js"'));
}
