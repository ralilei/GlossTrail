import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const hostSuite = fileURLToPath(new URL("../tests/g3-p0-plugin-flow.test.ts", import.meta.url)).replaceAll("\\", "/");

export default {
  root,
  plugins: [{
    name: "ob-ebook-host-suite-sourcemap",
    enforce: "post",
    transform(_code, id) {
      if (id !== hostSuite) return;
      const map = this.getCombinedSourcemap();
      // Keep the original line/column mappings. Vite 8.2.2 can overflow its
      // stack while parsing the inline map if this suite's full source is
      // embedded too. Empty strings keep Vite from re-embedding that content.
      map.sourcesContent?.fill("");
    },
  }],
  cacheDir: process.env.OB_EBOOK_G3_VITEST_CACHE_DIR,
  test: {
    environment: "node",
    include: ["tests/g3-p0-plugin-flow.test.ts"],
    passWithNoTests: false,
    cache: false,
    fsModuleCache: false,
    fsModuleCachePath: process.env.OB_EBOOK_G3_VITEST_FS_CACHE_DIR,
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 15000,
    hookTimeout: 20000,
  },
};
