# Demo architecture (draft with one false edge)

```mermaid
graph TD
  UI --> State
  UI --> Engine
  UI --> Worker
  Editor --> State
  Editor --> Engine
  State --> Engine
  Engine --> State
  Engine --> Resources
  Worker --> State
```
