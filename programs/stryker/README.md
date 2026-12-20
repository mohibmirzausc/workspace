# Stryker

StrykerJS (mutation testing for TypeScript and JavaScript) is not in nixpkgs, so it is packaged here with
`buildNpmPackage`. Only `code-hygiene --mutants` uses it, through `CODE_HYGIENE_STRYKER` (set by the wrapper in
`home.nix`).

- `package.json` pins the Stryker version.
- `package-lock.json` pins every dependency. Each was published at least one week before the lock was made.
- `npmDepsHash` in `default.nix` pins their tarballs.
- Install scripts are off (`--ignore-scripts`).

To update:

1. Change the version in `package.json` and `default.nix`.
2. In this folder, run `npm install --package-lock-only --ignore-scripts --before=<date one week ago>`.
3. Run `nix run nixpkgs#prefetch-npm-deps -- package-lock.json` and paste the hash into `default.nix`.
