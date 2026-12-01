// The program of OrZen Host.app. The LaunchAgent runs it with the launcher's command line; it runs
// that command as its child, passes on the signals launchd sends, and exits as the child does.
//
// macOS asks about and records what a process does to other apps, protected folders or the screen
// in the name of the process launchd started, the one responsible for every process below it.
// When launchd ran node itself, the agents' requests said "node", and what the user allowed
// applied to every program run by that node. Staying as node's parent keeps this app responsible:
// the requests say "OrZen Host" and the grants are its own.
//
// Inside the Mac app (docs/host-in-app.md) launchd runs it from the app's LaunchAgent, whose plist
// cannot name the user's home or where the app is: in its arguments and environment, `~/` is the
// home folder and `@app/` the app's Contents folder. ORZEN_LOG_DIR, when set, is where the Host's
// output goes, as host.log and host.error.log.
#include <fcntl.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <signal.h>
#include <stdlib.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void ignore(int signal) { (void)signal; }

/// The Contents folder of the app this one is inside: the path up to the last ".app/Contents/Library/".
static char *app_contents(void) {
    char path[PATH_MAX], resolved[PATH_MAX];
    uint32_t size = sizeof path;
    if (_NSGetExecutablePath(path, &size) != 0 || !realpath(path, resolved)) return NULL;
    char *found = NULL;
    for (char *at = strstr(resolved, ".app/Contents/Library/"); at; at = strstr(at + 1, ".app/Contents/Library/")) found = at;
    if (!found) return NULL;
    found[strlen(".app/Contents")] = 0;
    return strdup(resolved);
}

/// `~/…` and `@app/…` written out; anything else as it is.
static char *expand(const char *value, const char *contents) {
    const char *home = getenv("HOME");
    const char *base = NULL;
    size_t skip = 0;
    if (strncmp(value, "~/", 2) == 0 && home) { base = home; skip = 1; }
    else if (strncmp(value, "@app/", 5) == 0 && contents) { base = contents; skip = 4; }
    if (!base) return (char *)value;
    char *expanded = malloc(strlen(base) + strlen(value + skip) + 1);
    strcpy(expanded, base);
    strcat(expanded, value + skip);
    return expanded;
}

static void log_to(const char *folder, const char *name, int descriptor) {
    char path[PATH_MAX];
    snprintf(path, sizeof path, "%s/%s", folder, name);
    int file = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (file >= 0) { dup2(file, descriptor); close(file); }
}

int main(int argc, char *argv[]) {
    if (argc < 2) {
        fprintf(stderr, "usage: %s <program> [arguments...]\n", argv[0]);
        return 64;
    }

    char *contents = app_contents();
    for (int index = 1; index < argc; index++) argv[index] = expand(argv[index], contents);
    for (char **variable = environ; *variable; variable++) {
        char *equals = strchr(*variable, '=');
        if (!equals) continue;
        char *value = expand(equals + 1, contents);
        if (value == equals + 1) continue;
        size_t name = (size_t)(equals - *variable) + 1;
        char *entry = malloc(name + strlen(value) + 1);
        memcpy(entry, *variable, name);
        strcpy(entry + name, value);
        *variable = entry;
    }
    const char *logs = getenv("ORZEN_LOG_DIR");
    if (logs && *logs) {
        char folder[PATH_MAX];
        snprintf(folder, sizeof folder, "%s", logs);
        for (char *slash = folder + 1; *slash; slash++) {
            if (*slash != '/') continue;
            *slash = 0; mkdir(folder, 0755); *slash = '/';
        }
        mkdir(folder, 0755);
        log_to(logs, "host.log", STDOUT_FILENO);
        log_to(logs, "host.error.log", STDERR_FILENO);
    }

    // The signals wait blocked until sigwait takes them, so none is lost between spawning the
    // child and waiting for it. SIGCHLD gets a handler because an ignored signal is dropped
    // rather than kept pending.
    const int forwarded[] = {SIGTERM, SIGINT, SIGHUP, SIGQUIT};
    sigset_t waited;
    sigemptyset(&waited);
    for (size_t index = 0; index < sizeof forwarded / sizeof *forwarded; index++) sigaddset(&waited, forwarded[index]);
    sigaddset(&waited, SIGCHLD);
    signal(SIGCHLD, ignore);
    sigprocmask(SIG_BLOCK, &waited, NULL);

    posix_spawnattr_t attributes;
    posix_spawnattr_init(&attributes);
    sigset_t none;
    sigemptyset(&none);
    posix_spawnattr_setsigmask(&attributes, &none);
    posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGMASK);
    pid_t child;
    int error = posix_spawn(&child, argv[1], NULL, &attributes, &argv[1], environ);
    if (error) {
        fprintf(stderr, "OrZen Host: %s: %s\n", argv[1], strerror(error));
        return 127;
    }

    for (;;) {
        int received;
        sigwait(&waited, &received);
        if (received != SIGCHLD) {
            kill(child, received);
            continue;
        }
        int status;
        if (waitpid(child, &status, WNOHANG) != child) continue;
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
}
