import { Buffer } from "node:buffer";
import { extname } from "node:path";

import { rolldown } from "rolldown";
import { transform } from "rolldown/utils";

import { readDefaultExport } from "./shared";

import type { Plugin } from "rolldown";
import type { ComptimeCore, Evaluator } from "./shared";

const EVALUATION_VIRTUAL_PREFIX = "\0comptime:";

export type RolldownEvaluatorOptions = {
  core: Pick<ComptimeCore, "resolveId" | "load">;
  cwd?: string;
};

export type EvaluatorHost = {
  resolve(id: string, importer: string | undefined): Promise<HostResolved | null>;
  load(id: string): Promise<string | null>;
};

export type HostResolved = {
  id: string;
  external: boolean;
};

export class RolldownEvaluator implements Evaluator {
  readonly #core: Pick<ComptimeCore, "resolveId" | "load">;
  readonly #cwd: string;
  #host: EvaluatorHost | undefined;

  constructor(options: RolldownEvaluatorOptions) {
    this.#core = options.core;
    this.#cwd = options.cwd ?? process.cwd();
  }

  setHost(host: EvaluatorHost | undefined): void {
    this.#host = host;
  }

  async evaluate(virtualId: string): Promise<unknown> {
    let bundle = await rolldown({
      cwd: this.#cwd,
      input: virtualId,
      plugins: [this.#plugin()],
    });

    try {
      let output = await bundle.generate({
        format: "esm",
        codeSplitting: false,
      });
      let chunk = output.output.find((item) => item.type === "chunk");
      if (!chunk || chunk.type !== "chunk") {
        throw new Error("comptime rolldown evaluator did not emit an executable chunk");
      }

      let encoded = Buffer.from(chunk.code).toString("base64");
      let module = await import(`data:text/javascript;base64,${encoded}`);
      return readDefaultExport(module);
    } finally {
      await bundle.close();
    }
  }

  dispose(): Promise<void> {
    return Promise.resolve();
  }

  #plugin(): Plugin {
    return {
      name: "comptime-rolldown-evaluator",
      resolveId: async (source, importer) => {
        let evaluationAlias = readEvaluationAlias(source);
        if (evaluationAlias && this.#core.load(evaluationAlias) != null) {
          return evaluationAlias;
        }

        let virtual = this.#core.resolveId(source);
        if (virtual) return virtual;

        let hostResolved = await this.#host?.resolve(source, importer);
        if (hostResolved) {
          return hostResolved.external ? false : hostResolved.id;
        }

        return null;
      },
      load: async (id) => {
        let virtual = this.#core.load(id);
        if (virtual != null) {
          return id.includes("?comptime=")
            ? await transformVirtualModule(id, virtual, this.#cwd)
            : virtual;
        }

        return (await this.#host?.load(id)) ?? null;
      },
    };
  }
}

function readEvaluationAlias(id: string): string | undefined {
  return id.startsWith(EVALUATION_VIRTUAL_PREFIX)
    ? id.slice(EVALUATION_VIRTUAL_PREFIX.length)
    : undefined;
}

async function transformVirtualModule(id: string, code: string, cwd: string): Promise<string> {
  let filename = stripQuery(id);
  let result = await transform(filename, code, {
    cwd,
    lang: inferLang(filename),
    sourceType: "module",
    sourcemap: true,
  });
  if (result.errors.length > 0) {
    throw result.errors[0] ?? new Error("Rolldown transform failed");
  }
  return result.code;
}

function inferLang(id: string): "js" | "jsx" | "ts" | "tsx" {
  let extension = extname(id);
  if (extension === ".tsx") {
    return "tsx";
  }
  if (extension === ".jsx") {
    return "jsx";
  }
  if (extension === ".ts" || extension === ".mts" || extension === ".cts") {
    return "ts";
  }
  return "js";
}

function stripQuery(id: string): string {
  let index = id.indexOf("?");
  return index === -1 ? id : id.slice(0, index);
}
