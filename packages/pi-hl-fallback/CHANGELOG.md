# Changelog

## 0.2.0

### Minor Changes

- Add pi-hl-fallback: named model chains that continue the same task when a model is out of quota, rate limited, overloaded, down or rejects its credentials. Quota cooldowns are shared between sessions, and `/fallback` edits every chain and setting.
