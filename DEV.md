# Developing

## Local Dev Setup

- make sure node.js is installed
- make sure aicsimage python lib is installed
- `npm install`
- `npm run dev`
- supports ome.tif, .tif, and .czi provided they are self contained z stacks.
- note: the files will be placed in a temporary "cache" folder which should be periodically cleaned out.

## Public API check

Run `npm run check-three-api` to find Three.js types reachable through the main
`src/index.ts` exports. The check follows public signatures and inherited types,
but excludes private and protected members. It reports the first path found to
each type; deep imports are not checked. Types erased to `any` or independent
structural copies cannot be identified as Three.js types.

The check currently fails because the existing API exposes Three.js types. It is
not part of `npm run checks` until those existing leaks are addressed.

## Publishing

Requires that you have write access to `main` in this repository on GitHub. If
you do not have write access, ask someone who does to publish a new version for
you.

- Make sure you can run build successfully: `npm run build`
- Update version: `npm version {major|minor|patch}`
- Push to main: `git push origin main`
- Push tags: `git push origin tag v{X.X.X}`

The CI/CD pipeline will automatically publish the package to npm.
