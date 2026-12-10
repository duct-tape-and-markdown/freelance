# freelance bash completion
_freelance_completions() {
  local cur prev commands
  cur="${COMP_WORDS[COMP_CWORD]}"
  prev="${COMP_WORDS[COMP_CWORD-1]}"
  commands="init validate visualize status start advance context meta inspect reset memory catalog guide distill sources config completion"

  case "${COMP_WORDS[1]}" in
    memory)
      COMPREPLY=( $(compgen -W "status browse inspect search related by-source emit prune reset" -- "$cur") )
      return 0
      ;;
    context)
      COMPREPLY=( $(compgen -W "set" -- "$cur") )
      return 0
      ;;
    meta)
      COMPREPLY=( $(compgen -W "set" -- "$cur") )
      return 0
      ;;
    sources)
      COMPREPLY=( $(compgen -W "hash check validate" -- "$cur") )
      return 0
      ;;
    config)
      COMPREPLY=( $(compgen -W "show set-local" -- "$cur") )
      return 0
      ;;
    completion)
      COMPREPLY=( $(compgen -W "bash zsh fish" -- "$cur") )
      return 0
      ;;
    init)
      COMPREPLY=( $(compgen -W "--scope --client --workflows --starter --hooks --yes --dry-run" -- "$cur") )
      return 0
      ;;
    validate|visualize)
      COMPREPLY=( $(compgen -f -- "$cur") )
      return 0
      ;;
  esac

  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "$commands --help --version --quiet --verbose" -- "$cur") )
  fi
}
complete -F _freelance_completions freelance
