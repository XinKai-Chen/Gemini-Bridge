"""Command approval metadata shared by the service and native host."""
import os
import re
import shlex

from .i18n import load_ui_lang_pref, resolve_lang, t

PREFIX = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}", re.ASCII)
SHELL_SYNTAX = frozenset("|&;<>`$(){}[]*?~#\\\n\r")
HIGH_RISK = {
    "bash", "sh", "dash", "zsh", "fish", "env", "eval", "exec", "source",
    "sudo", "su", "doas", "rm", "dd", "mkfs", "shutdown", "poweroff", "reboot",
    "kill", "pkill", "killall", "systemctl", "chmod", "chown", "curl", "wget",
}


WINDOWS_HIGH_RISK = set("""
pwsh powershell powershell_ise cmd del erase rd rmdir rm ri format diskpart reg regedit
schtasks icacls cacls takeown iex invoke-expression invoke-command remove-item clear-content
remove-itemproperty start-process saps start rundll32 regsvr32 wscript cscript mshta
stop-computer restart-computer stop-process kill sp sc sc.exe bcdedit
""".split())


def windows_prefix(command):
    # Only this literal subset of PowerShell has a shareable prefix. Quotes
    # may group ordinary arguments, while backslashes remain path separators.
    if any(not (ch.isalnum() or ch in "_./:\\-+=' \"\t") for ch in command):
        return None
    lexer = shlex.shlex(command, posix=True)
    lexer.whitespace_split = True
    lexer.escape = ""
    try:
        words = list(lexer)
    except ValueError:
        return None
    if not words or not PREFIX.fullmatch(words[0]) or not command.lstrip().startswith(words[0]):
        return None
    name = words[0].lower().removesuffix(".exe")
    if name in WINDOWS_HIGH_RISK | HIGH_RISK or (name == "git" and "push" in words[1:]):
        return None
    return words[0]


def posix_command_prefix(command):
    if any(char in SHELL_SYNTAX or (ord(char) < 32 and char != "\t") for char in command):
        return None
    try:
        words = shlex.split(command, comments=False)
    except ValueError:
        return None
    if not words or not PREFIX.fullmatch(words[0]):
        return None
    prefix = words[0]
    executable = prefix.casefold()
    if executable in HIGH_RISK or executable.startswith("mkfs.") or (executable == "git" and "push" in words[1:]):
        return None
    return prefix


def command_prefix(command, *, posix: bool = False):
    if posix:
        return posix_command_prefix(command)
    if os.name == "nt":
        return windows_prefix(command)
    return posix_command_prefix(command)


def valid_prefixes(value):
    return (
        isinstance(value, list)
        and len(value) <= 64
        and all(
            isinstance(item, str) and (command_prefix(item) == item or posix_command_prefix(item) == item)
            for item in value
        )
        and len(set(value)) == len(value)
    )


def command_allow_options(prefix, prefixes, *, lang=None, directory=None):
    effective = resolve_lang(lang if lang is not None else load_ui_lang_pref(directory))
    options = []
    if prefix is not None and prefix not in prefixes and len(prefixes) < 64:
        options.append({
            "decision": "allow_similar",
            "label": t("command.allow_similar", lang=effective, prefix=prefix),
            "prefix": prefix,
        })
    options.append({
        "decision": "allow_all",
        "label": t("command.allow_all", lang=effective),
        "hint": t("command.allow_all_hint", lang=effective),
    })
    return options
