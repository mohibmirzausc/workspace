{ lib }:

lib.fileset.toSource {
  root = ../..;
  fileset = lib.fileset.unions [
    ./hooks/no-comments.ts
    ./hooks/secret-files.ts
    ./hooks/permission-gate.ts
    ../pi/extensions/no-comments.ts
  ];
}
