# Cross-imports

A sibling importing another sibling's internals can obscure ownership and create cycles. First merge responsibilities that always change together. Otherwise move a domain shared by existing consumers to their nearest common owner, or compose the siblings in their parent using explicit contracts. Keep an existing cross-import when it is the clearest dependency; explain non-obvious ownership at the boundary. Do not create an abstraction merely to remove an import.
