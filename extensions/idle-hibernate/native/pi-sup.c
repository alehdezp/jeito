#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

static volatile pid_t g_child_pid = -1;
static volatile sig_atomic_t g_stop_sig = 0;
static struct termios g_orig_tio;
static bool g_have_orig_tio = false;

static void forward_to_child(int sig) {
  g_stop_sig = sig;
  pid_t p = g_child_pid;
  if (p > 0) {
    kill(p, sig);
  }
}

static void on_hibernate_sig(int sig) {
  g_stop_sig = sig;
}

static int64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000LL);
}

static void restore_tio(void) {
  if (g_have_orig_tio) {
    tcsetattr(STDIN_FILENO, TCSANOW, &g_orig_tio);
  }
}

static void state_dir_path(char *out, size_t cap) {
  const char *home = getenv("HOME");
  if (!home || !*home) home = "/tmp";
  snprintf(out, cap, "%s/.local/state/pi-hibernate", home);
}

static char *read_entire_file(const char *path, size_t max_bytes, size_t *out_len) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) != 0 || st.st_size < 0 || (size_t)st.st_size > max_bytes) {
    close(fd);
    return NULL;
  }
  size_t len = (size_t)st.st_size;
  char *buf = malloc(len + 1);
  if (!buf) {
    close(fd);
    return NULL;
  }
  size_t off = 0;
  while (off < len) {
    ssize_t n = read(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      free(buf);
      close(fd);
      return NULL;
    }
    if (n == 0) break;
    off += (size_t)n;
  }
  close(fd);
  buf[off] = '\0';
  if (out_len) *out_len = off;
  return buf;
}

static bool json_escape(const char *in, char *out, size_t cap) {
  size_t j = 0;
  for (size_t i = 0; in[i] != '\0'; i++) {
    unsigned char c = (unsigned char)in[i];
    const char *esc = NULL;
    char tmp[8];
    if (c == '"') esc = "\\\"";
    else if (c == '\\') esc = "\\\\";
    else if (c == '\n') esc = "\\n";
    else if (c == '\r') esc = "\\r";
    else if (c == '\t') esc = "\\t";
    else if (c < 0x20) {
      snprintf(tmp, sizeof(tmp), "\\u%04x", c);
      esc = tmp;
    }
    if (esc) {
      size_t elen = strlen(esc);
      if (j + elen >= cap) return false;
      memcpy(out + j, esc, elen);
      j += elen;
    } else {
      if (j + 1 >= cap) return false;
      out[j++] = (char)c;
    }
  }
  out[j] = '\0';
  return true;
}

static int connect_herdr_socket(const char *sock_path) {
  if (!sock_path || !*sock_path) return -1;
  if (strlen(sock_path) >= sizeof(((struct sockaddr_un *)0)->sun_path)) return -1;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sock_path);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }
  return fd;
}

static bool write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    off += (size_t)n;
  }
  return true;
}

static void report_hibernated_to_herdr(const char *sock_path, const char *pane_id, const char *session_file) {
  int fd = connect_herdr_socket(sock_path);
  if (fd < 0) return;
  char esc_pane[256], esc_sess[PATH_MAX * 2];
  if (!json_escape(pane_id, esc_pane, sizeof(esc_pane))) {
    close(fd);
    return;
  }
  struct timeval tv;
  gettimeofday(&tv, NULL);
  unsigned long long seq =
      (unsigned long long)tv.tv_sec * 1000000ULL + (unsigned long long)tv.tv_usec + 50000ULL;
  char req[PATH_MAX * 3 + 512];
  int n;
  if (session_file && *session_file && strcmp(session_file, "FRESH") != 0 &&
      json_escape(session_file, esc_sess, sizeof(esc_sess))) {
    n = snprintf(
        req, sizeof(req),
        "{\"id\":\"pi-sup-report-%ld\",\"method\":\"pane.report_agent\",\"params\":{"
        "\"pane_id\":\"%s\",\"source\":\"herdr:pi\",\"agent\":\"pi\",\"state\":\"idle\","
        "\"message\":\"hibernated\",\"seq\":%llu,\"agent_session_path\":\"%s\","
        "\"resume_argv\":[\"pi\",\"--session\",\"%s\"]}}\n",
        (long)getpid(), esc_pane, seq, esc_sess, esc_sess);
  } else {
    n = snprintf(
        req, sizeof(req),
        "{\"id\":\"pi-sup-report-%ld\",\"method\":\"pane.report_agent\",\"params\":{"
        "\"pane_id\":\"%s\",\"source\":\"herdr:pi\",\"agent\":\"pi\",\"state\":\"idle\","
        "\"message\":\"hibernated\",\"seq\":%llu}}\n",
        (long)getpid(), esc_pane, seq);
  }
  if (n > 0 && (size_t)n < sizeof(req)) {
    (void)write_all(fd, req, (size_t)n);
    struct pollfd pfd = {.fd = fd, .events = POLLIN};
    if (poll(&pfd, 1, 300) > 0) {
      char sink[512];
      (void)read(fd, sink, sizeof(sink));
    }
  }
  close(fd);
}

static int subscribe_pane_focus(const char *sock_path) {
  int fd = connect_herdr_socket(sock_path);
  if (fd < 0) return -1;
  const char *sub =
      "{\"id\":\"pi-sup-sub\",\"method\":\"events.subscribe\","
      "\"params\":{\"subscriptions\":[{\"type\":\"pane.focused\"}]}}\n";
  if (!write_all(fd, sub, strlen(sub))) {
    close(fd);
    return -1;
  }
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  return fd;
}

static void check_focus_line(const char *line, const char *our_pane_id,
                             bool *saw_focus_event, bool *is_our_pane) {
  *saw_focus_event = false;
  *is_our_pane = false;
  if (!strstr(line, "\"pane_focused\"") && !strstr(line, "\"pane.focused\"")) return;
  const char *pk = strstr(line, "\"pane_id\"");
  if (!pk) return;
  const char *colon = strchr(pk + 9, ':');
  if (!colon) return;
  const char *q1 = strchr(colon + 1, '"');
  if (!q1) return;
  q1++;
  const char *q2 = strchr(q1, '"');
  if (!q2) return;
  size_t plen = (size_t)(q2 - q1);
  *saw_focus_event = true;
  if (strlen(our_pane_id) == plen && strncmp(q1, our_pane_id, plen) == 0) {
    *is_our_pane = true;
  }
}

static bool pane_is_focused(const char *sock_path, const char *pane_id) {
  int fd = connect_herdr_socket(sock_path);
  if (fd < 0) return false;
  char esc_pane[256];
  if (!json_escape(pane_id, esc_pane, sizeof(esc_pane))) {
    close(fd);
    return false;
  }
  char req[512];
  int n = snprintf(req, sizeof(req),
                   "{\"id\":\"pi-sup-chk-%ld\",\"method\":\"pane.get\",\"params\":{\"pane_id\":\"%s\"}}\n",
                   (long)getpid(), esc_pane);
  bool focused = false;
  if (n > 0 && (size_t)n < sizeof(req) && write_all(fd, req, (size_t)n)) {
    struct pollfd pfd = {.fd = fd, .events = POLLIN};
    if (poll(&pfd, 1, 300) > 0) {
      char buf[4096];
      ssize_t r = read(fd, buf, sizeof(buf) - 1);
      if (r > 0) {
        buf[r] = '\0';
        focused = strstr(buf, "\"focused\":true") != NULL;
      }
    }
  }
  close(fd);
  return focused;
}

// Return true iff `buf[0..len)` consists strictly of non-interactive terminal
// response / focus escape sequences (Focus-In/Out, DA1/DA2, CPR, OSC replies).
static bool is_terminal_noise_only(const char *buf, size_t len) {
  size_t i = 0;
  if (len == 0) return true;
  while (i < len) {
    if ((unsigned char)buf[i] != 0x1b) return false;
    if (i + 1 >= len) return false;
    char next = buf[i + 1];
    if (next == '[') {
      i += 2;
      if (i >= len) return false;
      // Focus-Out (\033[O) or Focus-In (\033[I)
      if (buf[i] == 'O' || buf[i] == 'I') {
        i += 1;
        continue;
      }
      // CSI parameter/intermediate bytes followed by DA ('c') or CPR ('R') or DECRPM ('y')
      if (buf[i] == '?' || buf[i] == '>' || buf[i] == '<' || (buf[i] >= '0' && buf[i] <= '9')) {
        while (i < len && ((buf[i] >= '0' && buf[i] <= '9') || buf[i] == ';' || buf[i] == '?' || buf[i] == '>' || buf[i] == '<' || buf[i] == '$')) {
          i++;
        }
        if (i < len && (buf[i] == 'c' || buf[i] == 'R' || buf[i] == 'y')) {
          i++;
          continue;
        }
      }
      return false;
    } else if (next == ']') {
      // OSC sequence terminated by BEL (0x07) or ST (\033\\)
      i += 2;
      bool terminated = false;
      while (i < len) {
        if (buf[i] == '\x07') {
          i++;
          terminated = true;
          break;
        }
        if (buf[i] == 0x1b && i + 1 < len && buf[i + 1] == '\\') {
          i += 2;
          terminated = true;
          break;
        }
        i++;
      }
      if (!terminated) return false;
      continue;
    } else {
      return false;
    }
  }
  return true;
}

// Drain trailing terminal escape responses without blind `tcflush()` that eats
// fast user keystrokes. Returns true immediately if real user input arrived.
static bool drain_terminal_responses(int fd, int max_wait_ms) {
  int64_t deadline = now_ms() + max_wait_ms;
  while (1) {
    int64_t rem = deadline - now_ms();
    if (rem <= 0) return false;
    struct pollfd pfd = {.fd = fd, .events = POLLIN};
    int rc = poll(&pfd, 1, rem > 25 ? 25 : (int)rem);
    if (rc <= 0) return false;
    if (!(pfd.revents & POLLIN)) return false;

    int avail = 0;
    if (ioctl(fd, FIONREAD, &avail) == 0 && avail <= 0) return false;

    char tmp[512];
    ssize_t n = read(fd, tmp, sizeof(tmp));
    if (n <= 0) return false;
    if (!is_terminal_noise_only(tmp, (size_t)n)) {
      return true;
    }
  }
}

static int spawn_and_wait(char **child_argv) {
  struct sigaction sa_ign = {0}, sa_fwd = {0}, sa_old_int, sa_old_term, sa_old_hup;
  sa_ign.sa_handler = SIG_IGN;
  sigemptyset(&sa_ign.sa_mask);
  sa_fwd.sa_handler = forward_to_child;
  sigemptyset(&sa_fwd.sa_mask);

  sigaction(SIGINT, &sa_ign, &sa_old_int);
  sigaction(SIGTERM, &sa_fwd, &sa_old_term);
  sigaction(SIGHUP, &sa_fwd, &sa_old_hup);

  g_stop_sig = 0;
  pid_t pid = fork();
  if (pid < 0) {
    perror("pi-sup: fork");
    sigaction(SIGINT, &sa_old_int, NULL);
    sigaction(SIGTERM, &sa_old_term, NULL);
    sigaction(SIGHUP, &sa_old_hup, NULL);
    return 1;
  }
  if (pid == 0) {
    signal(SIGINT, SIG_DFL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGHUP, SIG_DFL);
    execvp(child_argv[0], child_argv);
    perror("pi-sup: execvp");
    _exit(127);
  }

  g_child_pid = pid;
  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno == EINTR) continue;
    break;
  }
  g_child_pid = -1;

  sigaction(SIGINT, &sa_old_int, NULL);
  sigaction(SIGTERM, &sa_old_term, NULL);
  sigaction(SIGHUP, &sa_old_hup, NULL);

  restore_tio();

  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 1;
}

typedef enum {
  WAKE_RESUME = 0,
  WAKE_EXIT = 1,
} wake_action_t;

static wake_action_t hibernate_wait(const char *sock_path, const char *pane_id,
                                    const char *session_file, const char *screen) {
  const char *reset_modes =
      "\033[?1004l\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?2004l"
      "\033[?25h\033[0m\033[H\033[2J";
  (void)write_all(STDOUT_FILENO, reset_modes, strlen(reset_modes));
  if (screen && *screen) {
    (void)write_all(STDOUT_FILENO, screen, strlen(screen));
  }
  const char *banner =
      "\r\n\033[2m[pi hibernated · ~1 MB RAM · press any key or pause 1s focused to wake · Ctrl+C to exit]\033[0m";
  (void)write_all(STDOUT_FILENO, banner, strlen(banner));

  // Switch to raw mode BEFORE draining trailing terminal replies so user keystrokes
  // typed right after hibernation wake immediately instead of getting eaten by tcflush().
  struct termios raw_tio = g_orig_tio;
  raw_tio.c_lflag &= (tcflag_t)~(ICANON | ECHO);
  raw_tio.c_lflag |= ISIG;
  raw_tio.c_cc[VMIN] = 1;
  raw_tio.c_cc[VTIME] = 0;
  tcsetattr(STDIN_FILENO, TCSANOW, &raw_tio);

  if (drain_terminal_responses(STDIN_FILENO, 80)) {
    restore_tio();
    const char *waking = "\r\n\033[2m[waking pi session...]\033[0m\r\n";
    (void)write_all(STDOUT_FILENO, waking, strlen(waking));
    return WAKE_RESUME;
  }

  report_hibernated_to_herdr(sock_path, pane_id, session_file);
  int ev_fd = subscribe_pane_focus(sock_path);

  struct sigaction sa_stop = {0}, sa_old_int, sa_old_term, sa_old_hup;
  sa_stop.sa_handler = on_hibernate_sig;
  sigemptyset(&sa_stop.sa_mask);
  sigaction(SIGINT, &sa_stop, &sa_old_int);
  sigaction(SIGTERM, &sa_stop, &sa_old_term);
  sigaction(SIGHUP, &sa_stop, &sa_old_hup);
  g_stop_sig = 0;

  char ev_buf[8192];
  size_t ev_len = 0;
  int64_t focus_deadline_ms = 0;
  wake_action_t action = WAKE_EXIT;

  while (!g_stop_sig) {
    struct pollfd pfds[2];
    nfds_t nfds = 1;
    pfds[0].fd = STDIN_FILENO;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    if (ev_fd >= 0) {
      pfds[1].fd = ev_fd;
      pfds[1].events = POLLIN;
      pfds[1].revents = 0;
      nfds = 2;
    }

    int timeout_ms = -1;
    if (focus_deadline_ms > 0) {
      int64_t rem = focus_deadline_ms - now_ms();
      timeout_ms = rem <= 0 ? 0 : (rem > 60000 ? 60000 : (int)rem);
    }

    int rc = poll(pfds, nfds, timeout_ms);
    if (g_stop_sig) {
      action = WAKE_EXIT;
      break;
    }
    if (rc < 0) {
      if (errno == EINTR) continue;
      action = WAKE_EXIT;
      break;
    }

    if (pfds[0].revents & POLLIN) {
      // Ignore pure 3-byte late Focus-Out (\033[O) without eating user prompts.
      int avail = 0;
      if (ioctl(STDIN_FILENO, FIONREAD, &avail) == 0 && avail == 3) {
        char probe[4];
        ssize_t n = read(STDIN_FILENO, probe, 3);
        if (n == 3 && probe[0] == 0x1b && probe[1] == '[' && probe[2] == 'O') {
          continue;
        }
        // Any other 3-byte sequence (e.g. arrow key) wakes immediately.
        action = WAKE_RESUME;
        break;
      }
      // Keep user's keystroke(s) or `herdr agent prompt` inside the kernel PTY buffer
      // for pi to consume immediately on wake.
      action = WAKE_RESUME;
      break;
    }
    if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) {
      action = WAKE_EXIT;
      break;
    }

    if (ev_fd >= 0 && (pfds[1].revents & POLLIN)) {
      while (1) {
        if (ev_len >= sizeof(ev_buf) - 1) {
          ev_len = 0;
        }
        ssize_t n = read(ev_fd, ev_buf + ev_len, sizeof(ev_buf) - 1 - ev_len);
        if (n <= 0) {
          if (n == 0) {
            close(ev_fd);
            ev_fd = -1;
          }
          break;
        }
        ev_len += (size_t)n;
        ev_buf[ev_len] = '\0';
        char *start = ev_buf;
        char *nl;
        while ((nl = strchr(start, '\n')) != NULL) {
          *nl = '\0';
          bool saw_focus = false, is_ours = false;
          check_focus_line(start, pane_id, &saw_focus, &is_ours);
          if (saw_focus) {
            focus_deadline_ms = is_ours ? (now_ms() + 900) : 0;
          }
          start = nl + 1;
        }
        size_t rem_len = ev_len - (size_t)(start - ev_buf);
        if (rem_len > 0) memmove(ev_buf, start, rem_len);
        ev_len = rem_len;
      }
    } else if (ev_fd >= 0 && (pfds[1].revents & (POLLHUP | POLLERR))) {
      close(ev_fd);
      ev_fd = -1;
    }

    if (focus_deadline_ms > 0 && now_ms() >= focus_deadline_ms) {
      if (pane_is_focused(sock_path, pane_id)) {
        action = WAKE_RESUME;
        break;
      }
      focus_deadline_ms = 0;
    }
  }

  if (ev_fd >= 0) close(ev_fd);
  sigaction(SIGINT, &sa_old_int, NULL);
  sigaction(SIGTERM, &sa_old_term, NULL);
  sigaction(SIGHUP, &sa_old_hup, NULL);
  restore_tio();

  if (action == WAKE_RESUME) {
    const char *waking = "\r\n\033[2m[waking pi session...]\033[0m\r\n";
    (void)write_all(STDOUT_FILENO, waking, strlen(waking));
  } else {
    (void)write_all(STDOUT_FILENO, "\r\n", 2);
  }
  return action;
}

// Locate cli.js boundary (either explicit `--` separator after cli.js, or first arg ending in `cli.js`).
// Sets `*prefix_end` (exclusive index in `orig_argv`) and `*pi_args_start` (inclusive index in `orig_argv`).
static bool locate_cli_boundary(int orig_argc, char **orig_argv, int *prefix_end, int *pi_args_start) {
  for (int i = 1; i < orig_argc; i++) {
    if (strcmp(orig_argv[i], "--") == 0 && i >= 2) {
      *prefix_end = i;
      *pi_args_start = i + 1;
      return true;
    }
  }
  for (int i = 1; i < orig_argc; i++) {
    size_t len = strlen(orig_argv[i]);
    if (len >= 6 && strcmp(orig_argv[i] + len - 6, "cli.js") == 0) {
      *prefix_end = i + 1;
      *pi_args_start = i + 1;
      return true;
    }
  }
  return false;
}

// Pi CLI flags that consume the immediately following argv element as their value.
static bool option_takes_value(const char *arg) {
  return strcmp(arg, "--model") == 0 || strcmp(arg, "-m") == 0 ||
         strcmp(arg, "--provider") == 0 || strcmp(arg, "--thinking") == 0 ||
         strcmp(arg, "--mode") == 0 || strcmp(arg, "--models") == 0 ||
         strcmp(arg, "--tools") == 0 || strcmp(arg, "--api-key") == 0 ||
         strcmp(arg, "--system-prompt") == 0 || strcmp(arg, "--append-system-prompt") == 0 ||
         strcmp(arg, "--session-dir") == 0 || strcmp(arg, "--export") == 0 ||
         strcmp(arg, "-e") == 0 || strcmp(arg, "--extension") == 0 ||
         strcmp(arg, "--skill") == 0 || strcmp(arg, "--prompt-template") == 0 ||
         strcmp(arg, "--theme") == 0;
}

// Build wake argv preserving ALL original post-cli.js CLI flags (--model, --thinking, -e, etc.),
// stripping duplicate session-selector flags (--session, --session=*, -c, --continue, -r, --resume)
// AND any positional initial prompt arguments when resuming an existing session (!is_fresh).
static char **build_wake_argv(int orig_argc, char **orig_argv, int prefix_end, int pi_args_start,
                              const char *wake_session) {
  size_t max_slots = (size_t)orig_argc + 4;
  char **out = calloc(max_slots, sizeof(char *));
  if (!out) return NULL;

  int k = 0;
  for (int i = 0; i < prefix_end; i++) {
    out[k++] = orig_argv[i];
  }

  bool is_fresh = (!wake_session || strcmp(wake_session, "FRESH") == 0);
  bool after_double_dash = false;
  for (int i = pi_args_start; i < orig_argc; i++) {
    const char *arg = orig_argv[i];
    if (!after_double_dash && strcmp(arg, "--") == 0) {
      after_double_dash = true;
      if (is_fresh) out[k++] = (char *)arg;
      continue;
    }
    if (after_double_dash) {
      if (is_fresh) out[k++] = (char *)arg;
      continue;
    }
    if (strcmp(arg, "--session") == 0) {
      if (i + 1 < orig_argc) i++; // skip session value too
      continue;
    }
    if (strncmp(arg, "--session=", 10) == 0) {
      continue;
    }
    if (strcmp(arg, "-c") == 0 || strcmp(arg, "--continue") == 0 ||
        strcmp(arg, "-r") == 0 || strcmp(arg, "--resume") == 0) {
      continue;
    }
    if (option_takes_value(arg)) {
      out[k++] = (char *)arg;
      if (i + 1 < orig_argc) {
        out[k++] = orig_argv[++i];
      }
      continue;
    }
    if (!is_fresh && arg[0] != '-') {
      // Strip positional initial prompt so waking a hibernated session never replays it.
      continue;
    }
    out[k++] = (char *)arg;
  }

  if (!is_fresh) {
    out[k++] = "--session";
    out[k++] = (char *)wake_session;
  }
  out[k] = NULL;
  return out;
}

// Build initial argv (simply stripping any explicit `--` separator between cli.js and pi_args).
static char **build_initial_argv(int orig_argc, char **orig_argv, int prefix_end, int pi_args_start) {
  char **out = calloc((size_t)orig_argc + 2, sizeof(char *));
  if (!out) return NULL;
  int k = 0;
  for (int i = 0; i < prefix_end; i++) out[k++] = orig_argv[i];
  for (int i = pi_args_start; i < orig_argc; i++) out[k++] = orig_argv[i];
  out[k] = NULL;
  return out;
}

int main(int argc, char **argv) {
  // Deterministic self-test mode:
  //   pi-sup --print-wake-argv <wake_session> <node_bin> [node_flags...] <cli_js> [--] [pi_args...]
  if (argc >= 5 && strcmp(argv[1], "--print-wake-argv") == 0) {
    const char *wake_session = argv[2];
    int orig_argc = argc - 3;
    char **orig_argv = &argv[3];
    int prefix_end = 0, pi_args_start = 0;
    if (!locate_cli_boundary(orig_argc, orig_argv, &prefix_end, &pi_args_start)) {
      fprintf(stderr, "pi-sup: could not locate cli.js boundary\n");
      return 2;
    }
    char **rebuilt = build_wake_argv(orig_argc, orig_argv, prefix_end, pi_args_start, wake_session);
    if (!rebuilt) return 1;
    for (int i = 0; rebuilt[i] != NULL; i++) {
      printf("%s\n", rebuilt[i]);
    }
    free(rebuilt);
    return 0;
  }

  if (argc < 3) {
    fprintf(stderr, "usage: pi-sup <node_bin> [args...] <cli_js> [--] [pi_args...]\n");
    return 2;
  }

  if (tcgetattr(STDIN_FILENO, &g_orig_tio) == 0) {
    g_have_orig_tio = true;
  }

  int orig_argc = argc - 1;
  char **orig_argv = &argv[1];
  int prefix_end = 0, pi_args_start = 0;
  if (!locate_cli_boundary(orig_argc, orig_argv, &prefix_end, &pi_args_start)) {
    execvp(orig_argv[0], orig_argv);
    perror("pi-sup: execvp");
    return 127;
  }

  char pid_str[32];
  snprintf(pid_str, sizeof(pid_str), "%ld", (long)getpid());
  setenv("PI_HIBERNATE_SUPERVISOR_PID", pid_str, 1);

  const char *sock_path = getenv("HERDR_SOCKET_PATH");
  const char *pane_id = getenv("HERDR_PANE_ID");

  char sdir[PATH_MAX], arm_path[PATH_MAX], screen_path[PATH_MAX];
  state_dir_path(sdir, sizeof(sdir));
  snprintf(arm_path, sizeof(arm_path), "%s/%s.arm", sdir, pid_str);
  snprintf(screen_path, sizeof(screen_path), "%s/%s.screen", sdir, pid_str);

  char **initial_argv = build_initial_argv(orig_argc, orig_argv, prefix_end, pi_args_start);
  if (!initial_argv) return 1;
  char **cur_argv = initial_argv;
  char *wake_session = NULL;
  char **wake_argv = NULL;

  while (1) {
    int exit_code = spawn_and_wait(cur_argv);

    char *arm_data = read_entire_file(arm_path, 8192, NULL);
    if (!arm_data || exit_code != 0) {
      free(arm_data);
      unlink(arm_path);
      unlink(screen_path);
      free(wake_session);
      free(wake_argv);
      free(initial_argv);
      return exit_code;
    }

    char *screen_data = read_entire_file(screen_path, 524288, NULL);
    unlink(arm_path);
    unlink(screen_path);

    char *nl = strchr(arm_data, '\n');
    if (nl) *nl = '\0';
    if (!*arm_data) {
      free(arm_data);
      free(screen_data);
      free(wake_session);
      free(wake_argv);
      free(initial_argv);
      return exit_code;
    }

    free(wake_session);
    wake_session = strdup(arm_data);
    free(arm_data);

    wake_action_t action = hibernate_wait(sock_path ? sock_path : "", pane_id ? pane_id : "",
                                          wake_session, screen_data);
    free(screen_data);

    if (action != WAKE_RESUME) {
      free(wake_session);
      free(wake_argv);
      free(initial_argv);
      return 0;
    }

    free(wake_argv);
    wake_argv = build_wake_argv(orig_argc, orig_argv, prefix_end, pi_args_start, wake_session);
    if (!wake_argv) {
      free(wake_session);
      free(initial_argv);
      return 1;
    }
    cur_argv = wake_argv;
  }
}
