# Demo architecture

```mermaid
graph TD
  UI --> State
  UI --> Engine
  Editor --> State
  Editor --> Engine
  State --> Engine
  Engine --> State
  Engine --> Resources
  Worker --> State
```
