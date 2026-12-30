# Changelog

## 0.3.0

### Minor Changes

- Use Pi 1.12.0. Other Pi releases are no longer supported.

### Patch Changes

- Leave Claude output that broke a tool's schema to Pi's own retry. It no longer changes the model or starts a cooldown.

## 0.2.0

### Minor Changes

- Add pi-hl-fallback: named model chains that continue the same task when a model is out of quota, rate limited, overloaded, down or rejects its credentials. Quota cooldowns are shared between sessions, and `/fallback` edits every chain and setting.
