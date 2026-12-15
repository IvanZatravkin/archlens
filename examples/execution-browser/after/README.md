# Image pipeline fixture

A main-thread preview and a worker renderer share FrameView.

## Ownership

This is a source-analysis fixture, not a runnable image editor.

## Change under review

The live renderer supplies animation settings; the main-thread preview omits them.
