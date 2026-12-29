#define _GNU_SOURCE
#include <sys/prctl.h>
#include <unistd.h>

int main(void) {
    /* Linux comm names are limited to 15 bytes; executable/command path stays full. */
    (void)prctl(PR_SET_NAME, "shadowclient-co", 0, 0, 0);

    /* Do nothing and consume essentially no CPU until the launcher stops us. */
    for (;;) {
        pause();
    }
}
