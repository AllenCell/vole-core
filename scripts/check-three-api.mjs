import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const threeDeclaration = /(?:^|\/)node_modules\/(?:@types\/three|three)(?:\/|$)/;

function isThreeMember(symbol) {
  return symbol?.declarations?.some((declaration) =>
    threeDeclaration.test(declaration.getSourceFile().fileName.replaceAll("\\", "/"))
  );
}

function isThreeSymbol(symbol) {
  return symbol?.declarations?.some(
    (declaration) =>
      threeDeclaration.test(declaration.getSourceFile().fileName.replaceAll("\\", "/")) &&
      (ts.isClassDeclaration(declaration) ||
        ts.isInterfaceDeclaration(declaration) ||
        ts.isTypeAliasDeclaration(declaration) ||
        ts.isEnumDeclaration(declaration) ||
        ts.isSourceFile(declaration) ||
        ts.isModuleDeclaration(declaration))
  );
}

function isPrivateDeclaration(declaration) {
  return (
    (ts.getCombinedModifierFlags(declaration) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0 ||
    (declaration.name && ts.isPrivateIdentifier(declaration.name))
  );
}

function isPrivate(symbol) {
  return symbol.declarations?.some(isPrivateDeclaration);
}

function isStandardLibrarySymbol(symbol, program) {
  return (
    symbol?.declarations?.length > 0 &&
    symbol.declarations.every((declaration) => program.isSourceFileDefaultLibrary(declaration.getSourceFile()))
  );
}

/**
 * Inspect the public types reachable from an entry point. Returns the first path
 * to each Three.js type occurrence; private and protected members are excluded.
 */
export function findThreeLeaks(program, entryFile) {
  const checker = program.getTypeChecker();
  const entry = program.getSourceFile(entryFile);
  if (!entry) {
    throw new Error(`Entry point not found in TypeScript program: ${entryFile}`);
  }
  const moduleSymbol = checker.getSymbolAtLocation(entry);
  if (!moduleSymbol) {
    throw new Error(`Entry point is not a module: ${entryFile}`);
  }

  const visited = new Set();
  const visitedNodes = new Set();
  const leaks = [];

  function visitTypeNode(node, trail) {
    if (!node || visitedNodes.has(node)) {
      return;
    }
    visitedNodes.add(node);
    if (ts.isTypeNode(node)) {
      visitType(checker.getTypeFromTypeNode(node), trail, node);
    }
    ts.forEachChild(node, (child) => visitTypeNode(child, trail));
  }

  function visitDeclaration(declaration, trail) {
    for (const parameter of declaration.typeParameters ?? []) {
      visitTypeNode(parameter.constraint, `${trail} constraint`);
      visitTypeNode(parameter.default, `${trail} default`);
    }
    if (declaration.type) {
      visitTypeNode(declaration.type, trail);
    }
    for (const parameter of declaration.parameters ?? []) {
      visitTypeNode(parameter.type, `${trail}(${parameter.name.getText()})`);
    }
  }

  function visitType(type, trail, location) {
    if (!type || visited.has(type)) {
      return;
    }
    visited.add(type);

    const symbol = type.aliasSymbol ?? type.getSymbol();
    const threeSymbol = [type.aliasSymbol, type.getSymbol()].find(isThreeSymbol);
    if (threeSymbol) {
      leaks.push({ path: trail, type: checker.typeToString(type), location });
      return;
    }

    if (type.isUnionOrIntersection()) {
      for (const part of type.types) {
        visitType(part, trail, location);
      }
    }
    for (const argument of type.aliasTypeArguments ?? []) {
      visitType(argument, trail, location);
    }
    if (type.flags & ts.TypeFlags.Object && type.objectFlags & ts.ObjectFlags.Reference) {
      for (const argument of checker.getTypeArguments(type)) {
        visitType(argument, trail, location);
      }
    }
    if (type.flags & ts.TypeFlags.TypeParameter) {
      visitType(checker.getBaseConstraintOfType(type), trail, location);
      visitType(type.getDefault(), trail, location);
      return;
    }
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || isStandardLibrarySymbol(symbol, program)) {
      return;
    }

    for (const declaration of symbol?.declarations ?? []) {
      visitDeclaration(declaration, trail);
    }
    if (type.flags & ts.TypeFlags.Object && type.objectFlags & ts.ObjectFlags.ClassOrInterface) {
      for (const base of checker.getBaseTypes(type)) {
        visitType(base, `${trail} base`, location);
      }
    }
    for (const property of checker.getPropertiesOfType(type)) {
      if (isPrivate(property) || isThreeMember(property) || property.getName() === "prototype") {
        continue;
      }
      const declaration = property.valueDeclaration ?? property.declarations?.[0] ?? location;
      for (const member of property.declarations ?? []) {
        visitDeclaration(member, `${trail}.${property.getName()}`);
      }
      visitType(checker.getTypeOfSymbolAtLocation(property, declaration), `${trail}.${property.getName()}`, declaration);
    }
    for (const kind of [ts.SignatureKind.Call, ts.SignatureKind.Construct]) {
      for (const signature of checker.getSignaturesOfType(type, kind)) {
        const declaration = signature.getDeclaration() ?? location;
        if (isPrivateDeclaration(declaration)) {
          continue;
        }
        visitDeclaration(declaration, trail);
        for (const parameter of signature.getParameters()) {
          const parameterLocation = parameter.valueDeclaration ?? parameter.declarations?.[0] ?? declaration;
          visitType(
            checker.getTypeOfSymbolAtLocation(parameter, parameterLocation),
            `${trail}(${parameter.getName()})`,
            parameterLocation
          );
        }
        visitType(checker.getReturnTypeOfSignature(signature), `${trail} return`, declaration);
        for (const parameter of signature.getTypeParameters() ?? []) {
          visitType(parameter, `${trail} type parameter`, declaration);
        }
      }
    }
    for (const info of checker.getIndexInfosOfType(type)) {
      visitType(info.keyType, `${trail} index key`, info.declaration ?? location);
      visitType(info.type, `${trail} index value`, info.declaration ?? location);
    }
  }

  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0] ?? entry;
    for (const exportedDeclaration of symbol.declarations ?? []) {
      visitDeclaration(exportedDeclaration, exported.getName());
    }
    if (symbol.flags & ts.SymbolFlags.Value) {
      visitType(checker.getTypeOfSymbolAtLocation(symbol, declaration), exported.getName(), declaration);
    }
    if (symbol.flags & ts.SymbolFlags.Type) {
      visitType(checker.getDeclaredTypeOfSymbol(symbol), exported.getName(), declaration);
    }
  }
  return leaks;
}

function main() {
  const configPath = path.join(root, "tsconfig.types.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const config = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root);
  const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
  const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
  if (diagnostics.length) {
    console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: () => root,
      getCanonicalFileName: (file) => file,
      getNewLine: () => "\n",
    }));
    process.exitCode = 1;
    return;
  }
  const leaks = findThreeLeaks(program, path.join(root, "src/index.ts"));
  for (const leak of leaks) {
    const sourceFile = leak.location.getSourceFile();
    const position = sourceFile.getLineAndCharacterOfPosition(leak.location.getStart());
    console.error(`${path.relative(root, sourceFile.fileName)}:${position.line + 1} ${leak.path}: ${leak.type}`);
  }
  if (leaks.length) {
    console.error(`Found ${leaks.length} public Three.js type(s).`);
    process.exitCode = 1;
  } else {
    console.log("No public Three.js types found.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
