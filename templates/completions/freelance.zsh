#compdef freelance
_freelance() {
  local -a commands
  commands=(
    'init:Set up Freelance for a project or user'
    'validate:Validate graph definitions'
    'visualize:Export graph as Mermaid or DOT diagram'
    'status:Show loaded graphs and active traversals'
    'start:Start a new traversal on a graph'
    'advance:Move to the next node by taking an edge'
    'context:Update traversal context'
    'meta:Update traversal meta tags'
    'inspect:Read-only introspection of current graph state'
    'reset:Clear a traversal'
    'memory:Query and manage the knowledge graph'
    'catalog:Emit the error-code catalog'
    'guide:Show authoring guide'
    'distill:Get a prompt for distilling a task into a workflow'
    'sources:Manage source bindings'
    'config:Show or update configuration'
    'completion:Output shell completion script'
  )

  _arguments -C \
    '--verbose[Verbose output]' \
    '(-q --quiet)'{-q,--quiet}'[Quiet mode]' \
    '1:command:->cmds' \
    '*::arg:->args'

  case "$state" in
    cmds)
      _describe -t commands 'freelance command' commands
      ;;
    args)
      case $words[1] in
        memory)
          local -a subcmds
          subcmds=('status:Show counts' 'browse:Browse entities' 'inspect:Entity details' 'search:Full-text search' 'related:Find related entities' 'by-source:Propositions by source' 'emit:Emit propositions' 'prune:Prune dead source rows' 'reset:Delete the memory database')
          _describe -t commands 'memory command' subcmds
          ;;
        context)
          local -a subcmds
          subcmds=('set:Set context key=value pairs')
          _describe -t commands 'context command' subcmds
          ;;
        meta)
          local -a subcmds
          subcmds=('set:Merge meta key=value tags')
          _describe -t commands 'meta command' subcmds
          ;;
        sources)
          local -a subcmds
          subcmds=('hash:Hash source files' 'check:Check source staleness' 'validate:Validate all sources')
          _describe -t commands 'sources command' subcmds
          ;;
        config)
          local -a subcmds
          subcmds=('show:Show merged configuration' 'set-local:Set a value in config.local.yml')
          _describe -t commands 'config command' subcmds
          ;;
        completion)
          local -a subcmds
          subcmds=('bash:Bash completion script' 'zsh:Zsh completion script' 'fish:Fish completion script')
          _describe -t commands 'shell' subcmds
          ;;
        validate)
          _files -/
          ;;
        visualize)
          _files -g '*.workflow.yaml'
          ;;
      esac
      ;;
  esac
}
_freelance
