// Lanzador de MiHOME: arranca el programa que se le pasa y espera a que termine.
// Existe para que macOS pida y guarde el permiso de «volúmenes extraíbles» a nombre de
// MiHOME.app y no de todo Python. Uso: MiHOME.app/Contents/MacOS/mihome /usr/bin/python3 script.py
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <errno.h>

extern char **environ;
static pid_t hijo = 0;
static void pasa(int s) { if (hijo > 0) kill(hijo, s); }

int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "uso: mihome programa [argumentos]\n"); return 64; }
    signal(SIGTERM, pasa); signal(SIGINT, pasa); signal(SIGHUP, pasa);
    int e = posix_spawn(&hijo, argv[1], NULL, NULL, argv + 1, environ);
    if (e) { fprintf(stderr, "mihome: %s\n", strerror(e)); return 71; }
    int st;
    while (waitpid(hijo, &st, 0) < 0) if (errno != EINTR) return 71;
    return WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
}
