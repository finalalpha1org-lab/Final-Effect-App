# Experimental full collision mesh

Setting `collider.userData.collisionSettings['Full Collision Mesh'] = true` opts a collider into indexing all nondegenerate faces, rather than stride sampling. Default is unchanged. Toggling invalidates the cached surface.

This is an internal prototype, not a UI control. Full indexing can be substantially more expensive in memory and CPU on large meshes; benchmark on target mobile devices before exposing it broadly. It does not provide continuous collision detection, guarantee no tunneling, implement dihedral bending, or resolve cloth self-collision. The focused test demonstrates a previously sampled-out triangle becoming visible and checks cache behavior.

Lab validation ran the same change and focused test alongside cloth/volume and existing lab regression tests. GitHub base and lab differ; the exact PR branch has not been built or tested end-to-end and needs CI/review. No device benchmarking was performed.
