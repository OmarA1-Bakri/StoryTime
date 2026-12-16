import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const functionsDir = join(root, "convex");
const generatedDir = join(functionsDir, "_generated");
const config = ts.parseJsonConfigFileContent(
  {
    extends: "./tsconfig.base.json",
    compilerOptions: {
      allowJs: true,
      checkJs: true,
      jsx: "preserve",
      types: ["node"],
      typeRoots: ["node_modules/@types", "apps/web/node_modules/@types"],
    },
    include: ["convex/**/*"],
    exclude: ["convex/_generated", "**/node_modules"],
  },
  ts.sys,
  root,
);

const host = ts.createCompilerHost(config.options);
const pathKey = (file) => host.getCanonicalFileName(resolve(file));
const virtualFiles = new Map();
const missingGenerated = ["api", "dataModel", "server"].filter(
  (name) =>
    ![".ts", ".d.ts"].some((extension) => ts.sys.fileExists(join(generatedDir, name + extension))),
);

if (missingGenerated.length > 0) {
  // Mirror the generated declarations with public Convex types and the actual schema and modules.
  const apiModules = config.fileNames
    .map((file) => relative(functionsDir, file).split(sep).join("/"))
    .filter((file) => /^(?![#.])[^. ]+\.(?:tsx?|jsx?|[cm][jt]s)$/.test(basename(file)))
    .filter((file) => file !== "schema.ts" && file !== "schema.js")
    .sort()
    .map((file) => {
      const name = file.replace(/\.[^.]+$/, "");
      const specifier = `../${file.replace(/\.([cm]?)tsx?$/, ".$1js")}`;
      return `${JSON.stringify(name)}: typeof import(${JSON.stringify(specifier)});`;
    })
    .join("\n");
  const declarations = {
    api: `
      import type { ApiFromModules, FilterApi, FunctionReference, FunctionType } from "convex/server";
      type FullApi = ApiFromModules<{ ${apiModules} }>;
      export declare const api: FilterApi<FullApi, FunctionReference<FunctionType, "public">>;
      export declare const internal: FilterApi<FullApi, FunctionReference<FunctionType, "internal">>;
    `,
    dataModel: `
      import type { DataModelFromSchemaDefinition, DocumentByName, SystemTableNames, TableNamesInDataModel } from "convex/server";
      import type { GenericId } from "convex/values";
      import schema from "../schema.js";
      export type DataModel = DataModelFromSchemaDefinition<typeof schema>;
      export type TableNames = TableNamesInDataModel<DataModel>;
      export type Doc<TableName extends TableNames> = DocumentByName<DataModel, TableName>;
      export type Id<TableName extends TableNames | SystemTableNames> = GenericId<TableName>;
    `,
    server: `
      import type { ActionBuilder, GenericActionCtx, GenericDatabaseReader, GenericDatabaseWriter, GenericMutationCtx, GenericQueryCtx, HttpActionBuilder, MutationBuilder, QueryBuilder } from "convex/server";
      import type { DataModel } from "./dataModel.js";
      export declare const action: ActionBuilder<DataModel, "public">;
      export declare const internalAction: ActionBuilder<DataModel, "internal">;
      export declare const mutation: MutationBuilder<DataModel, "public">;
      export declare const internalMutation: MutationBuilder<DataModel, "internal">;
      export declare const query: QueryBuilder<DataModel, "public">;
      export declare const internalQuery: QueryBuilder<DataModel, "internal">;
      export declare const httpAction: HttpActionBuilder;
      export type ActionCtx = GenericActionCtx<DataModel>;
      export type MutationCtx = GenericMutationCtx<DataModel>;
      export type QueryCtx = GenericQueryCtx<DataModel>;
      export type DatabaseReader = GenericDatabaseReader<DataModel>;
      export type DatabaseWriter = GenericDatabaseWriter<DataModel>;
    `,
  };
  for (const name of missingGenerated) {
    // Use virtual .ts files so declaration errors surface even with skipLibCheck enabled.
    virtualFiles.set(pathKey(join(generatedDir, `${name}.ts`)), declarations[name]);
  }
}

const readSourceFile = host.getSourceFile;
host.fileExists = (file) => virtualFiles.has(pathKey(file)) || ts.sys.fileExists(file);
host.directoryExists = (dir) =>
  pathKey(dir) === pathKey(generatedDir) || ts.sys.directoryExists(dir);
host.readFile = (file) => virtualFiles.get(pathKey(file)) ?? ts.sys.readFile(file);
host.getSourceFile = (file, languageVersion, onError, shouldCreateNewSourceFile) => {
  const source = virtualFiles.get(pathKey(file));
  return source === undefined
    ? readSourceFile(file, languageVersion, onError, shouldCreateNewSourceFile)
    : ts.createSourceFile(file, source, languageVersion);
};

const probe = join(functionsDir, "__typecheck_schema_probe__.ts");
const selfTest = process.argv.includes("--self-test");
if (selfTest) {
  if (ts.sys.fileExists(probe)) throw new Error("Convex schema probe path is already in use");
  virtualFiles.set(
    pathKey(probe),
    `import { internalMutation } from "./_generated/server";
     export const probe = internalMutation({
       args: {},
       handler: (ctx) => ctx.db.insert("familyMembers", { storytimeInvalidProbeField: true }),
     });`,
  );
}

const roots = selfTest ? [probe] : config.fileNames;
const program = ts.createProgram(roots, config.options, host);
const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
const formatHost = {
  getCanonicalFileName: host.getCanonicalFileName,
  getCurrentDirectory: () => root,
  getNewLine: () => ts.sys.newLine,
};

if (diagnostics.length > 0) console.error(ts.formatDiagnostics(diagnostics, formatHost).trimEnd());

if (selfTest) {
  const [error] = diagnostics;
  const rejected =
    diagnostics.length === 1 &&
    error.code === 2353 &&
    error.file?.fileName &&
    pathKey(error.file.fileName) === pathKey(probe) &&
    ts.flattenDiagnosticMessageText(error.messageText, "\n").includes("storytimeInvalidProbeField");
  if (rejected) {
    console.log("Convex schema self-test passed. TypeScript rejected the in-memory insert field.");
  } else {
    console.error("Convex schema self-test expected exactly one unknown-field diagnostic.");
    process.exitCode = 1;
  }
} else if (diagnostics.length > 0) {
  process.exitCode = 1;
} else {
  const declarationsSource = missingGenerated.length
    ? "virtual Convex declarations"
    : "generated types";
  console.log(`Checked ${roots.length} Convex source files with ${declarationsSource}.`);
}
