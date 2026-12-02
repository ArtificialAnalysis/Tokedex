import { optionsFor, publicChildren, publicCommands } from './schema.js';
import { commandName } from './command-name.js';

export function completionScript(shell: string): string {
  const commands = [...publicCommands()];
  const specs = [...new Map(commands.flatMap(({ node }) => optionsFor(node)).map((o) => [o.name, o])).values()];
  const requiredValue = specs.filter((o) => !['boolean', 'field-list'].includes(o.type.kind)).map((o) => `--${o.name}`).join('|');
  const knownWords = [...new Set(commands.map(({ node }) => node.name))].join('|');
  const cases = commands.map(({ node, path }) => {
    const candidates = [...publicChildren(node).map((c) => c.name),
      ...optionsFor(node).flatMap((o) => [`--${o.name}`, ...o.aliases.map((a) => `-${a}`)])];
    return { path: path.join(' '), candidates: candidates.join(' ') };
  });
  const argumentPaths = commands.filter(({ node }) => node.arguments.length).map(({ path }) => path.join(' '));
  const requiredArguments = commands.flatMap(({ node, path }) => {
    const count = node.arguments.findLastIndex((argument) => argument.required) + 1;
    return count ? [{ path: path.join(' '), count }] : [];
  });
  const argumentEnums = commands.flatMap(({ node, path }) => node.arguments.flatMap((argument, index) => argument.type.kind === 'enum'
    ? [{ path: path.join(' '), index, values: argument.type.values.join(' ') }] : []));
  const transitions = commands.filter(({ path }) => path.length).map(({ path }) => path.join(' '));
  const enumCases = commands.flatMap(({ node, path }) => optionsFor(node).flatMap((o) => o.type.kind === 'enum'
    ? [{ key: `${path.join(' ')}|--${o.name}`, values: o.type.values.join(' ') }] : []));
  if (shell === 'fish') {
    const helper = `__${commandName.replaceAll('-', '_')}_path`;
    return `# Generated from the ${commandName} command schema.\nfunction ${helper}
  set -l path ''
  set -l skip 0
  set -l optional 0
  set -l positionals 0
  set -l tokens (commandline -opc)
  for word in $tokens[2..-1]
    if test $skip = 1
      set skip 0
      continue
    end
    if test $optional = 1
      set optional 0
      set -l required 0
      switch $path
${requiredArguments.map(({ path, count }) => `        case '${path}'\n          set required ${count}`).join('\n')}
      end
      if test $positionals -ge $required
        if not string match -q -- '-*' $word; and not contains -- $word ${knownWords.split('|').join(' ')}
          continue
        end
      end
    end
    switch $word
      case ${requiredValue.split('|').map((name) => `'${name}'`).join(' ')}
        set skip 1
        continue
      case --json
        set optional 1
        continue
      case '-*'
        continue
    end
    set -l candidate (string trim -- "$path $word")
    switch $candidate
${transitions.map((path) => `      case '${path}'\n        set path $candidate\n        set positionals 0`).join('\n')}
      case '*'
        switch $path
          case ${argumentPaths.map((path) => `'${path}'`).join(' ')}
            set positionals (math $positionals + 1)
        end
    end
  end
  if test "$argv[1]" = arguments
    echo $positionals
  else
    echo "${commandName}:$path"
  end
end
complete -c ${commandName} -f
${cases.map(({ path, candidates }) => `complete -c ${commandName} -n "test (${helper}) = '${commandName}:${path}'" -a '${candidates}'`).join('\n')}
${argumentEnums.map(({ path, index, values }) => `complete -c ${commandName} -n "test (${helper}) = '${commandName}:${path}'; and test (${helper} arguments) = ${index}" -a '${values}'`).join('\n')}
${enumCases.map(({ key, values }) => {
    const [path, flag] = key.split('|');
    return `complete -c ${commandName} -n "test (${helper}) = '${commandName}:${path}'" -l '${flag!.slice(2)}' -r -a '${values}'`;
  }).join('\n')}
`;
  }
  const isZsh = shell === 'zsh';
  return `${isZsh ? `#compdef ${commandName}` : `# Generated from the ${commandName} command schema.`}
_tokedex_complete() {
  local command_path='' word candidate choices='' previous='' skip=0 optional=0 positionals=0 required=0 i
  ${isZsh ? 'for ((i=2; i<CURRENT; i++)); do\n    word=${words[i]}' : 'for ((i=1; i<COMP_CWORD; i++)); do\n    word=${COMP_WORDS[i]}'}
    if ((skip)); then skip=0; previous="$word"; continue; fi
    if ((optional)); then
      optional=0
      required=0
      case "$command_path" in
${requiredArguments.map(({ path, count }) => `        '${path}') required=${count} ;;`).join('\n')}
      esac
      if ((positionals >= required)); then
        case "$word" in ${knownWords}) ;; -*) ;; *) continue ;; esac
      fi
    fi
    case "$word" in
      ${requiredValue}) skip=1; previous="$word"; continue ;;
      --json) optional=1; continue ;;
      -*) continue ;;
    esac
    candidate="\${command_path:+$command_path }$word"
    case "$candidate" in
      ${transitions.map((path) => `'${path}'`).join('|')}) command_path="$candidate"; positionals=0 ;;
      *) case "$command_path" in ${argumentPaths.map((path) => `'${path}'`).join('|')}) ((positionals+=1)) ;; esac ;;
    esac
  done
  case "$command_path" in
${cases.map(({ path, candidates }) => `    '${path}') choices='${candidates}' ;;`).join('\n')}
  esac
  case "$command_path|$positionals" in
${argumentEnums.map(({ path, index, values }) => `    '${path}|${index}') choices="$choices ${values}" ;;`).join('\n')}
  esac
  if ((skip)); then
    choices=''
    case "$command_path|$previous" in
${enumCases.map(({ key, values }) => `      '${key}') choices='${values}' ;;`).join('\n')}
    esac
  fi
  ${isZsh ? 'compadd -- ${(z)choices}' : 'COMPREPLY=($(compgen -W "$choices" -- "${COMP_WORDS[COMP_CWORD]}"))'}
}
${isZsh ? `compdef _tokedex_complete ${commandName}` : `complete -F _tokedex_complete ${commandName}`}
`;
}
