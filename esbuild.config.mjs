import { context } from "esbuild";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";

async function license(packageRoot) {
  const names = await readdir(packageRoot);
  const files = names.filter((name) =>
    /^(licen[cs]e|notice)(?:[-.]|$)/iu.test(name),
  );
  if (packageRoot.endsWith("/clean-git-ref")) {
    return (
      "clean-git-ref by Eli White\n" +
      (await readFile("licenses/Apache-2.0.txt", "utf8"))
    );
  }
  if (packageRoot.endsWith("/diff3")) {
    const diff = await readFile(`${packageRoot}/diff3.js`, "utf8");
    const onp = await readFile(`${packageRoot}/onp.js`, "utf8");
    return diff.split("\n\n")[0] + "\n" + onp.split("*/")[0];
  }
  if (!files.length)
    throw new Error(`No license file found for ${packageRoot}`);
  return (
    await Promise.all(
      files.sort().map((name) => readFile(`${packageRoot}/${name}`, "utf8")),
    )
  ).join("\n");
}

await mkdir("obsidian-remote-sync", { recursive: true });

const ctx = await context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "node:fs/promises",
    "node:path",
    "node:http",
    "node:child_process",
  ],
  format: "cjs",
  platform: "browser",
  target: "es2022",
  outfile: "obsidian-remote-sync/main.js",
  write: false,
  metafile: true,
  minify: !process.argv.includes("--watch"),
  plugins: [
    {
      name: "bundle-licenses",
      setup(build) {
        build.onEnd(async (result) => {
          if (result.errors.length) return;
          const output = result.outputFiles[0];
          const inputs =
            result.metafile.outputs["obsidian-remote-sync/main.js"].inputs;
          const packages = [
            ...new Set(
              Object.entries(inputs).flatMap(([path, info]) => {
                if (!info.bytesInOutput) return [];
                const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(
                  path,
                );
                return match ? [match[1]] : [];
              }),
            ),
          ].sort();
          const notices = await Promise.all(
            packages.map(
              async (root) =>
                `Third-party: ${root.slice(root.lastIndexOf("node_modules/") + "node_modules/".length)}\n${await license(root)}`,
            ),
          );
          const text = [await readFile("LICENSE", "utf8"), ...notices].join(
            "\n\n",
          );
          await writeFile(
            output.path,
            `/*!\n${text.replaceAll("*/", "* /")}\n*/\n${output.text}`,
          );
        });
      },
    },
  ],
});
if (process.argv.includes("--watch")) await ctx.watch();
else {
  try {
    await ctx.rebuild();
  } finally {
    await ctx.dispose();
  }
  for (const file of ["manifest.json", "styles.css"])
    await cp(file, `obsidian-remote-sync/${file}`);
}
