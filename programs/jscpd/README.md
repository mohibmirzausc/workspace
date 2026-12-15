# jscpd

jscpd (copy/paste detector) is not in nixpkgs, so it is packaged here with `buildNpmPackage`.

- `package.json` pins the jscpd version.
- `package-lock.json` pins every dependency.
- `npmDepsHash` in `default.nix` pins their tarballs.
- Install scripts are off (`--ignore-scripts`).

To update:

1. Change the jscpd version in `package.json` and `default.nix`.
2. In this folder, run `npm install --package-lock-only --ignore-scripts`.
3. Run `nix run nixpkgs#prefetch-npm-deps -- package-lock.json` and paste the hash into `default.nix`.
