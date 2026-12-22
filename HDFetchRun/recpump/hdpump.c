/*
 * hdpump — R0 skeleton.
 *
 * Purpose at R0 is only to prove the build/runtime plumbing on the M616T:
 *   - cross-built for ARMv7 hard-float against the vendor glibc 2.18 (time32 ABI),
 *   - started through the vendor's own __libc_start_main (no Debian crt files),
 *   - dlopen()s libnexus/libnxclient the way the vendor apps do,
 *   - reports which NEXUS symbols this firmware actually exposes.
 *
 * No tuning, no pumping, no writes. R1 adds --probe-frontends, R2 the recpump dump.
 */
#define _DEFAULT_SOURCE
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>
#include <time.h>
#include <unistd.h>

#define HDPUMP_VERSION "0.5-r4recpump-20261204"

/* Target platform.  The default is the FetchTV M616T (gen3); define
 * HDFR_TARGET_M605T for the FetchTV M605T (gen2).  The source is shared across
 * both; only the vendor ABI facts and the runtime loader paths differ. */
#ifdef HDFR_TARGET_M605T
#define HDPUMP_TARGET "m605t"
/* Verified against DWARF in the gen2 box's nxserver (NxClient_* structs) and
 * against nexus.ko / libzebra.so for the Recpump/frontend layouts. */
#define ABI_NXCLIENT_JOIN             48
#define ABI_NXCLIENT_ALLOC            28
#define ABI_NXCLIENT_ALLOC_RESULTS   328
#define ABI_NXCLIENT_CONNECT        1416
#define ABI_FRONTEND_ACQUIRE          16
#define ABI_FRONTEND_CAPABILITIES     51
#else
#define HDPUMP_TARGET "m616t"
/* Verified against DWARF in this box's /usr/local/bin/nxserver/play (see
 * box2-artifacts/phoenixdvr-abi/nexus-abi.h). These are compile-time facts about
 * the vendor ABI, printed so a deployed binary can be matched to its header. */
#define ABI_NXCLIENT_JOIN            312
#define ABI_NXCLIENT_ALLOC            40
#define ABI_NXCLIENT_ALLOC_RESULTS   332
#define ABI_NXCLIENT_CONNECT        1936
#define ABI_FRONTEND_ACQUIRE          16
#define ABI_FRONTEND_CAPABILITIES     60
#endif

#ifdef HDFR_TARGET_M605T
#if !defined(__mips__) || !defined(__MIPSEL__)
#error "M605T hdpump must be built for little-endian MIPS"
#endif
#else
#if !defined(__ARM_EABI__) || !defined(__ARM_PCS_VFP)
#error "hdpump must be built for armv7 hard-float"
#endif
#if defined(__TIME_BITS) && __TIME_BITS != 32
#error "hdpump must be built with the vendor time32 ABI"
#endif
#endif

typedef struct { const char *name; int required; } sym_t;

static const sym_t client_syms[] = {
    {"NxClient_GetDefaultJoinSettings", 1},
    {"NxClient_Join",                   1},
    {"NxClient_Uninit",                 1},
    {"NxClient_Alloc",                  0},
    {"NxClient_Connect",                0},
    {"NEXUS_Frontend_GetDefaultAcquireSettings", 1},
    {"NEXUS_Frontend_Acquire",          1},
    {"NEXUS_Frontend_GetCapabilities",  1},
    {"NEXUS_Frontend_Release",          1},
    {"NEXUS_Recpump_GetDefaultOpenSettings", 1},
    {"NEXUS_Recpump_GetDefaultSettings", 1},
    {"NEXUS_Recpump_GetDefaultAddPidChannelSettings", 1},
    {"NEXUS_Recpump_Open",              1},
    {"NEXUS_Recpump_AddPidChannel",     1},
    {"NEXUS_Recpump_Start",             1},
    {"NEXUS_Recpump_Stop",              1},
    {"NEXUS_Recpump_GetDataBuffer",     1},
    {"NEXUS_Recpump_DataReadComplete",  1},
    {"NEXUS_Recpump_RemoveAllPidChannels", 1},
    {"NEXUS_Recpump_Close",             1},
    {"NEXUS_Recpump_GetStatus",         0},
    {"NEXUS_PidChannel_Open",           1},
    {"NEXUS_PidChannel_GetDefaultSettings", 0},
    {"NEXUS_PidChannel_Close",          1},
    {NULL, 0}
};

/* libzebra is separate from the client library and lives outside /usr/local/lib. */
static const sym_t tuner_syms[] = {
    {"DTV_frontend_init",            1},
    {"DTV_frontend_GetTunerModule",  1},
    {"DTV_frontend_Tune",            1},
    {"DTV_frontend_GetLockStatus",   1},
    {"DTV_frontend_ConnectParserBand", 1},
    {"DTV_frontend_GetQuality",      0},
    {"DTV_frontend_GetStrength",     0},
    {"DTV_frontend_CloseTunerModule", 0},
    {"yhw_gpio_setOutputValue",      0},
    {NULL, 0}
};

static int failures;

static const char *const lib_dirs[] = {"/usr/local/lib", "/home/hybroad/lib", "/lib", NULL};

/* libzebra.so uses freetype/png/z symbols without declaring DT_NEEDED, so those
 * libraries must be loaded RTLD_GLOBAL first — the same order the vendor's own
 * preload list uses. Search both vendor library directories; the split between
 * them differs from the reference project's single tuner-libs directory. */
#ifdef HDFR_TARGET_M605T
/* The gen2 image ships libpng15 and has no libadpcm; libzebra's undefined
 * freetype/png/z/json/polar/popt symbols still need the global preload. */
static const char *const preload[] = {
    "libfreetype.so.6", "libpng15.so.15", "libz.so.1",
    "libjson.so.0", "libpolar_scbt.so", "libpopt.so.0", NULL
};
#else
static const char *const preload[] = {
    "libfreetype.so.6", "libpng16.so.16", "libz.so.1",
    "libjson.so.0", "libadpcm.so", "libpolar_scbt.so", "libpopt.so.0", NULL
};
#endif

static void *open_global(const char *path) {
    void *h = dlopen(path, RTLD_NOW | RTLD_GLOBAL);
    printf("DLOPEN %-46s %s\n", path, h ? "OK" : dlerror());
    if (!h) failures++;
    return h;
}

static int preload_globals(void) {
    for (const char *const *n = preload; *n; n++) {
        char path[128];
        int loaded = 0;
        for (const char *const *d = lib_dirs; *d && !loaded; d++) {
            snprintf(path, sizeof path, "%s/%s", *d, *n);
            if (access(path, R_OK)) continue;
            void *h = dlopen(path, RTLD_NOW | RTLD_GLOBAL);
            printf("PRELOAD %-40s %s\n", path, h ? "OK" : dlerror());
            loaded = h != NULL;
            if (!h) failures++;
        }
        if (!loaded) { printf("PRELOAD %-40s NOT FOUND\n", *n); failures++; }
    }
    return failures;
}

/* dlsym on RTLD_DEFAULT so symbols resolve regardless of which library exports them. */
static void check(const sym_t *list, const char *label) {
    int present = 0, missing = 0;
    printf("\n[%s]\n", label);
    for (const sym_t *s = list; s->name; s++) {
        void *p = dlsym(RTLD_DEFAULT, s->name);
        printf("  %-40s %s\n", s->name, p ? "PRESENT" : (s->required ? "MISSING" : "absent"));
        if (p) present++;
        else { missing++; if (s->required) failures++; }
    }
    printf("  -> %d present, %d missing\n", present, missing);
}

/* ---- R1: join the NxClient and read what the server exposes ---------------- */

static void *sym(const char *name) {
    void *p = dlsym(RTLD_DEFAULT, name);
    if (!p) printf("  MISSING %s\n", name);
    return p;
}

/* NxClient_JoinSettings is 312 bytes with name[32] at offset 0. */
static int nx_join(const char *name) {
    void (*info)(void *) = NULL;
    int (*join)(const void *) = NULL;
    *(void **)(&info) = sym("NxClient_GetDefaultJoinSettings");
    *(void **)(&join) = sym("NxClient_Join");
    if (!info || !join) return 2;
    unsigned settings[512 / 4];
    memset(settings, 0, sizeof settings);
    info(settings);
    snprintf((char *)settings, 32, "%s", name);
    alarm(20);
    int rc = join(settings);
    alarm(0);
    return rc ? 3 : 0;
}

static int probe_frontends(void) {
    void (*acq_defaults)(void *) = NULL;
    void *(*acquire)(const void *) = NULL;
    void (*caps)(void *, void *) = NULL;
    void (*release)(void *) = NULL;
    *(void **)(&acq_defaults) = sym("NEXUS_Frontend_GetDefaultAcquireSettings");
    *(void **)(&acquire)     = sym("NEXUS_Frontend_Acquire");
    *(void **)(&caps)        = sym("NEXUS_Frontend_GetCapabilities");
    *(void **)(&release)     = sym("NEXUS_Frontend_Release");
    if (!acq_defaults || !acquire || !caps || !release) return 20;

    /* What does the server consider the default acquire request? */
    unsigned d[64 / 4];
    memset(d, 0, sizeof d);
    acq_defaults(d);
    printf("ACQUIRE_DEFAULTS words=[%08x %08x %08x %08x]\n",
           d[0], d[1], d[2], d[3]);

    int found = 0;
    for (unsigned mode = 0; mode < 4; mode++)
    for (unsigned i = 0; i < 8; i++) {
        /* 16-byte acquire settings: mode at 0 (1 = by index), index at 0xc. */
        unsigned s[64 / 4];
        memset(s, 0, sizeof s);
        acq_defaults(s);
        s[0] = mode;
        s[0xc / 4] = i;
        void *h = acquire(s);
        if (mode != 1) { printf("FRONTEND MODE=%u INDEX=%u HANDLE=%p\n", mode, i, h); continue; }
        if (!h) { printf("FRONTEND INDEX=%u ACQUIRED=0\n", i); continue; }
        unsigned char c[128];
        memset(c, 0, sizeof c);
        caps(h, c);
        /* 60-byte capabilities: qam at 4, ofdm at 0xa (vendor layout). */
        printf("FRONTEND INDEX=%u ACQUIRED=1 QAM=%u OFDM=%u "
               "words=[%08x %08x %08x %08x]\n",
               i, c[4], c[0xa],
               ((unsigned *)c)[0], ((unsigned *)c)[1],
               ((unsigned *)c)[2], ((unsigned *)c)[3]);
        release(h);
        found++;
    }
    printf("FRONTEND_PROBE_DONE FOUND=%d\n", found);
    return 0;
}

/* ---- R1b: tuner modules through libzebra, the path the vendor app uses ----- */

/* Vendor NEXUS_Frontend module layout, as used by the reference implementation:
 *   m[0]        == 1
 *   m[0x2c/4]   == parser handle
 *   m[0x38/4]   == frequency in kHz (tune input)
 *   m[0x40/4]   == bandwidth in MHz (tune input)
 *   m[0x74/4]   == tuner entry point (must equal MXL101SF_HY_Tune)
 * The gen2 M605T module is the same shape but its call table sits 16 bytes
 * earlier: tuner at 0x64 (DTV_frontend_Tune loads *(m+0x64) on gen2). */
#define FE_KIND   0
#define FE_PARSER 0x2c
#define FE_FREQ   0x38
#define FE_BW     0x40
#ifdef HDFR_TARGET_M605T
#define FE_TUNER  0x64
#define HDPUMP_TUNERS 3
#else
#define FE_TUNER  0x74
#define HDPUMP_TUNERS 4
#endif

static int tuner_probe(unsigned freq_khz, unsigned bw, int index) {
    int (*init)(void) = NULL;
    unsigned *(*module)(int) = NULL;
    int (*tune)(void *) = NULL;
    int (*lock)(void *) = NULL;
    *(void **)(&init)   = sym("DTV_frontend_init");
    *(void **)(&module) = sym("DTV_frontend_GetTunerModule");
    *(void **)(&tune)   = sym("DTV_frontend_Tune");
    *(void **)(&lock)   = sym("DTV_frontend_GetLockStatus");
    void *expected = sym("MXL101SF_HY_Tune");
    if (!init || !module || !tune || !lock || !expected) return 20;

    alarm(30);
    int rc = init();
    alarm(0);
    printf("DTV_frontend_init -> %d\n", rc);
    if (rc) { printf("HDPUMP_R1B_RESULT FAIL init\n"); return 1; }

    unsigned *m[5] = {0};
    int valid = 0;
    for (int i = 1; i <= HDPUMP_TUNERS; i++) {
        m[i] = module(i);
        if (!m[i]) { printf("MODULE %d NULL\n", i); continue; }
        int kind = (int)m[i][FE_KIND / 4];
        int tuner_ok = ((uintptr_t)m[i][FE_TUNER / 4] == (uintptr_t)expected);
        printf("MODULE %d ptr=%p kind=%d tuner_match=%d parser=%p\n",
               i, (void *)m[i], kind, tuner_ok, (void *)m[i][FE_PARSER / 4]);
        if (kind == 1 && tuner_ok) valid++;
    }
    printf("MODULE_PROBE valid=%d of %d\n", valid, HDPUMP_TUNERS);
    if (!valid) { printf("HDPUMP_R1B_RESULT FAIL modules\n"); return 1; }
    if (!freq_khz) { printf("HDPUMP_R1B_RESULT PASS modules-only\n"); return 0; }

    if (index < 1 || index > HDPUMP_TUNERS || !m[index]) {
        fprintf(stderr, "bad tuner index %d\n", index);
        return 64;
    }
    /* Tune through the module the same way the vendor app and the reference
     * implementation do: frequency in kHz, bandwidth in MHz, written in place. */
    m[index][FE_FREQ / 4] = freq_khz;
    m[index][FE_BW / 4] = bw;
    printf("TUNE module=%d freq=%u bw=%u\n", index, freq_khz, bw);
    alarm(20);
    rc = tune(m[index]);
    alarm(0);
    printf("DTV_frontend_Tune -> %d\n", rc);
    int locked = 0;
    for (int i = 0; i < 6 && !locked; i++) {
        int v = lock(m[index]);
        printf("  lock[%d] -> %d\n", i, v);
        if (v == 1) locked = 1;
        else if (v < 0) break;
        usleep(300000);
    }
    printf("HDPUMP_R1B_RESULT %s\n", locked ? "PASS locked" : "FAIL no-lock");
    fflush(NULL);
    return locked ? 0 : 1;
}

/* ---- signal: probe DTV_frontend_GetQuality / GetStrength ------------------- */

/* Both getters resolve from libzebra but the pump never calls them and no
 * headers ship, so neither the signature nor the scale is known. Each
 * plausible shape is selectable, so a wrong guess crashes one run of this
 * subcommand instead of the serving binary: 0 f(module), 1 f(module,int*),
 * 2 f(index), 3 f(index,int*). */

static int signal_probe(unsigned freq_khz, unsigned bw, int index,
                         unsigned secs, int shape) {
    int (*init)(void) = NULL;
    unsigned *(*module)(int) = NULL;
    int (*tune)(void *) = NULL;
    int (*lock)(void *) = NULL;
    void *pq = sym("DTV_frontend_GetQuality");
    void *ps = sym("DTV_frontend_GetStrength");
    *(void **)(&init)   = sym("DTV_frontend_init");
    *(void **)(&module) = sym("DTV_frontend_GetTunerModule");
    *(void **)(&tune)   = sym("DTV_frontend_Tune");
    *(void **)(&lock)   = sym("DTV_frontend_GetLockStatus");
    if (!init || !module || !tune || !lock) return 20;
    printf("GETTERS quality=%p strength=%p shape=%d\n", pq, ps, shape);
    if (!pq || !ps) { printf("HDPUMP_SIGNAL_RESULT FAIL missing-getters\n"); return 1; }

    alarm(30);
    int rc = init();
    alarm(0);
    printf("DTV_frontend_init -> %d\n", rc);
    if (rc) return 1;

    unsigned *m = module(index);
    if (!m) { printf("MODULE %d NULL\n", index); return 1; }
    m[FE_FREQ / 4] = freq_khz;
    m[FE_BW / 4] = bw;
    printf("TUNE module=%d freq=%u bw=%u\n", index, freq_khz, bw);
    alarm(20);
    rc = tune(m);
    alarm(0);
    printf("DTV_frontend_Tune -> %d\n", rc);

    int locked = 0;
    for (int i = 0; i < 8 && !locked; i++) {
        int v = lock(m);
        printf("  lock[%d] -> %d\n", i, v);
        if (v == 1) locked = 1;
        else if (v < 0) break;
        usleep(300000);
    }
    if (!locked) { printf("HDPUMP_SIGNAL_RESULT FAIL no-lock\n"); return 1; }

    for (unsigned t = 0; t < secs; t++) {
        int l = lock(m), q = -1, s = -1, qrc = 0, src = 0;
        if (shape == 0) {
            int (*gq)(void *) = NULL, (*gs)(void *) = NULL;
            *(void **)(&gq) = pq; *(void **)(&gs) = ps;
            q = gq(m); s = gs(m);
        } else if (shape == 1) {
            int (*gq)(void *, int *) = NULL, (*gs)(void *, int *) = NULL;
            *(void **)(&gq) = pq; *(void **)(&gs) = ps;
            qrc = gq(m, &q); src = gs(m, &s);
        } else if (shape == 2) {
            int (*gq)(int) = NULL, (*gs)(int) = NULL;
            *(void **)(&gq) = pq; *(void **)(&gs) = ps;
            q = gq(index); s = gs(index);
        } else {
            int (*gq)(int, int *) = NULL, (*gs)(int, int *) = NULL;
            *(void **)(&gq) = pq; *(void **)(&gs) = ps;
            qrc = gq(index, &q); src = gs(index, &s);
        }
        printf("t=%u lock=%d quality=%d strength=%d qrc=%d src=%d\n",
               t, l, q, s, qrc, src);
        usleep(500000);
    }
    printf("HDPUMP_SIGNAL_RESULT PASS shape=%d\n", shape);
    fflush(NULL);
    return 0;
}

/* ---- R2: pull TS out of the recpump and validate it ------------------------ */

typedef unsigned U;

static void ready_cb(void *ctx, int param) { (void)ctx; (void)param; }

/* Fill the Recpump data-ready callback in whatever layout this firmware's
 * NEXUS_RecpumpSettings uses.  gen3 (M616T) takes the callback in word 1;
 * gen2 (M605T) has the callbacks at 0x38 (function) and 0x40 (user context,
 * both must be non-zero for NEXUS_Recpump_SetSettings to accept them). */
static void pump_set_callbacks(void *pump, U *settings) {
    /* Gen2's GetDefaultSettings initialises callback descriptors at 0x04,
     * 0x10, 0x20 and 0x2c; the data-ready descriptor is the first, exactly as
     * on gen3 (word 1 = function, word 2 = context). 0x38/0x40 are not
     * callbacks (SetSettings treats them as tagged DMA objects). */
    static int ready_ctx;
    (void)pump;
    settings[1] = (U)(uintptr_t)&ready_cb;
    settings[2] = (U)(uintptr_t)&ready_ctx;
    settings[3] = 0;
}

struct pidcount { unsigned pid, n; };

static int capture(unsigned freq_khz, unsigned bw, unsigned secs, int index,
                   const char *out) {
    int (*init)(void) = NULL;
    unsigned *(*module)(int) = NULL;
    int (*tune)(void *) = NULL, (*lock)(void *) = NULL;
    int (*connect)(void *, void *) = NULL;
    void *(*pump_open)(U, const void *) = NULL;
    int (*get_settings)(void *, void *) = NULL;
    int (*set_settings)(void *, const void *) = NULL;
    int (*start)(void *) = NULL;
    void (*stop)(void *) = NULL, (*remove_all)(void *) = NULL;
    int (*pid_close)(void *) = NULL;
    void (*pump_close)(void *) = NULL;
    int (*get_data)(void *, const void **, U *) = NULL;
    int (*read_complete)(void *, U) = NULL;
    void *(*pid_open)(void *, U, const void *) = NULL;
    int (*add_pid)(void *, void *, const void *) = NULL;

#define R(t, n) do { *(void **)(&(t)) = sym(n); if (!(t)) return 21; } while (0)
    R(init, "DTV_frontend_init");
    R(module, "DTV_frontend_GetTunerModule");
    R(tune, "DTV_frontend_Tune");
    R(lock, "DTV_frontend_GetLockStatus");
    R(connect, "DTV_frontend_ConnectParserBand");
    R(pump_open, "NEXUS_Recpump_Open");
    R(get_settings, "NEXUS_Recpump_GetSettings");
    R(set_settings, "NEXUS_Recpump_SetSettings");
    R(start, "NEXUS_Recpump_Start");
    R(stop, "NEXUS_Recpump_Stop");
    R(remove_all, "NEXUS_Recpump_RemoveAllPidChannels");
    R(pid_close, "NEXUS_PidChannel_Close");
    R(pump_close, "NEXUS_Recpump_Close");
    R(get_data, "NEXUS_Recpump_GetDataBuffer");
    R(read_complete, "NEXUS_Recpump_DataReadComplete");
    R(pid_open, "NEXUS_PidChannel_Open");
    R(add_pid, "NEXUS_Recpump_AddPidChannel");
    void (*open_defaults)(void *) = NULL, (*pid_defaults)(void *) = NULL,
         (*add_defaults)(void *) = NULL;
    R(open_defaults, "NEXUS_Recpump_GetDefaultOpenSettings");
    R(pid_defaults, "NEXUS_PidChannel_GetDefaultSettings");
    R(add_defaults, "NEXUS_Recpump_GetDefaultAddPidChannelSettings");
#undef R

    if (init()) { printf("INIT_FAILED\n"); return 1; }
    unsigned *m = module(index);
    if (!m) { printf("MODULE %d NULL\n", index); return 1; }
    m[FE_FREQ / 4] = freq_khz;
    m[FE_BW / 4] = bw;
    if (tune(m)) { printf("TUNE_FAILED\n"); return 1; }
    int locked = 0;
    for (int i = 0; i < 6 && !locked; i++) {
        int v = lock(m);
        if (v == 1) locked = 1;
        else if (v < 0) break;
        else usleep(300000);
    }
    printf("TUNE program=%u lock=%d\n", freq_khz, locked);
    if (!locked) return 1;

    void *parser = (void *)m[FE_PARSER / 4];
    if (!parser || connect(m, parser)) { printf("PARSER_CONNECT_FAILED\n"); return 1; }

    U os[1024] = {0}, ps[1024] = {0}, as[1024] = {0}, settings[1024] = {0};
    open_defaults(os); os[2] = 1024 * 1024;
    pid_defaults(ps); add_defaults(as);
    /* The handle value is an opaque tag the reference implementation uses; the
     * API only needs it to be distinct from other pumps. */
    void *pump = pump_open(0xfefefefeU, os);
    if (!pump) { printf("PUMP_OPEN_FAILED\n"); return 1; }
    if (get_settings(pump, settings)) { printf("PUMP_GET_SETTINGS_FAILED\n"); return 1; }
    pump_set_callbacks(pump, settings);
    if (set_settings(pump, settings)) { printf("PUMP_SET_SETTINGS_FAILED\n"); return 1; }

    static const unsigned base[] = {0, 16, 17, 18, 20};
    void *pids[8] = {0};
    unsigned opened = 0;
    for (unsigned i = 0; i < sizeof base / sizeof base[0]; i++) {
        pids[i] = pid_open(parser, base[i], ps);
        if (!pids[i]) { printf("PID_OPEN_FAILED pid=%u\n", base[i]); break; }
        if (add_pid(pump, pids[i], as)) { printf("PID_ADD_FAILED pid=%u\n", base[i]); break; }
        opened++;
    }
    printf("PUMP_OPEN ok pids=%u\n", opened);
    if (!opened) { pump_close(pump); return 1; }
    if (start(pump)) { printf("PUMP_START_FAILED\n"); return 1; }

    FILE *f = fopen(out, "wb");
    if (!f) { printf("OPEN_OUTPUT_FAILED %s\n", out); return 1; }
    struct pidcount pc[96];
    unsigned npc = 0;
    unsigned long long bytes_total = 0, packets = 0, bad_sync = 0;
    unsigned char pending[188];
    unsigned have = 0;
    long deadline = (long)secs;
    struct { long s; long ns; } t0;
    clock_gettime(CLOCK_MONOTONIC, (struct timespec *)&t0);
    for (;;) {
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        if (now.tv_sec - t0.s >= deadline) break;
        const void *buf = NULL;
        U got = 0;
        if (get_data(pump, &buf, &got)) { printf("GET_DATA_FAILED\n"); break; }
        if (!got) { usleep(2000); continue; }
        if (!buf || got > 1024 * 1024) { printf("BAD_BUFFER %u\n", got); break; }
        bytes_total += got;
        fwrite(buf, 1, got, f);
        const unsigned char *p = buf;
        for (U i = 0; i < got; i++) {
            pending[have++] = p[i];
            if (have < 188) continue;
            have = 0;
            if (pending[0] != 0x47) { bad_sync++; continue; }
            packets++;
            unsigned pid = ((unsigned)(pending[1] & 0x1f) << 8) | pending[2];
            unsigned k;
            for (k = 0; k < npc; k++) if (pc[k].pid == pid) { pc[k].n++; break; }
            if (k == npc && npc < 96) { pc[npc].pid = pid; pc[npc].n = 1; npc++; }
        }
        read_complete(pump, got);
    }
    fclose(f);
    printf("CAPTURE bytes=%llu packets=%llu bad_sync=%llu distinct_pids=%u\n",
           bytes_total, packets, bad_sync, npc);
    for (unsigned i = 0; i < npc && i < 12; i++)
        printf("  pid=%-5u packets=%u\n", pc[i].pid, pc[i].n);
    stop(pump);
    remove_all(pump);
    for (unsigned i = 0; i < opened; i++) if (pids[i]) pid_close(pids[i]);
    pump_close(pump);
    int ok = packets > 1000 && bad_sync * 100 < packets;
    printf("HDPUMP_R2_RESULT %s\n", ok ? "PASS" : "FAIL");
    fflush(NULL);
    return ok ? 0 : 1;
}

/* ---- R3: loopback HTTP with one tuner shared per frequency ---------------- */

#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>

#ifdef HDFR_TARGET_M605T
#define MAX_SESSIONS 2   /* tuner 1 stays with the vendor live view; 3 tuners total */
#else
#define MAX_SESSIONS 3   /* tuner 1 stays with the vendor live view */
#endif
#define MAX_SUBS 8
#define RING_BYTES (512 * 1024)
#define MAX_ES 32

struct session;

struct sub {
    int fd;
    unsigned sid;               /* 0 = whole mux */
    unsigned pmt;               /* discovered PMT pid for sid != 0 */
    unsigned es[MAX_ES];
    unsigned char st[MAX_ES];   /* stream_type per ES: only video needs a keyframe */
    int nes;
    int wait_key;               /* service mode: hold ES until a random access point */
    int missing_logged;         /* a PMT listed a PID the pump never opened */
    long long attached_ms;      /* gate releases on a timer even if no RAI is ever set */
    unsigned char *ring;
    size_t head, len;
    unsigned long long bytes, drops;
    int live;
    pthread_t th;
    struct session *sess;
    unsigned char cc;           /* PAT continuity counter for rewrites */
    int warm;                   /* attached to a session nobody else was using */
    long long first_ms;         /* ms from attach to first decodable video packet */
    int first_gated;            /* 1 = released on a keyframe, 0 = gate timer */
    int first_logged;
};

struct session {
    unsigned freq, bw;
    int index;
    int refs, state;            /* 0 idle, 1 tuning, 2 live, 3 failed */
    int pid_limit;
    pthread_t th;
    pthread_mutex_t mu;
    int stop;
    struct sub *subs[MAX_SUBS];
    int nsubs;
    unsigned long long bytes;
    unsigned pids[96];          /* what the pump was told to open (diagnostics) */
    int np;
    /* Signal sample, refreshed by the session thread about once a second.
     * Kept here so /status never touches the frontend: a register read in the
     * HTTP handler would block every status poll behind the demodulator. */
    void *module;
    int sig_lock, sig_quality, sig_strength;
    /* Warm hold bookkeeping. idle_since is when the last subscriber left (0
     * while anyone is attached); warm_gen is bumped by every attach and by
     * out-of-band closes, so a timer armed for an older idle period knows it
     * no longer owns the session and must not retire it. */
    long long idle_since;
    int warm_gen;
};

/* Warm hold: keep a multiplex tuned for this long after its last subscriber
 * leaves, so a reconnect (a media server re-opening the URL, a scanner retrying,
 * a viewer zapping back) attaches to the live session instead of paying tune +
 * lock + the PAT/PMT walk again. Costs one tuner per warmed multiplex, exactly
 * like a warm recorder. 0 disables it and restores the old behaviour. */
static int warm_secs = 0;

static struct session *sessions[MAX_SESSIONS];
static pthread_mutex_t reg_mu = PTHREAD_MUTEX_INITIALIZER;

/* vendor entry points resolved once, used by every session/subscriber thread */
static struct {
    int (*init)(void);
    unsigned *(*module)(int);
    int (*tune)(void *), (*lock)(void *), (*connect)(void *, void *);
    void *(*pump_open)(U, const void *);
    int (*get_settings)(void *, void *), (*set_settings)(void *, const void *);
    int (*start)(void *);
    void (*stop)(void *), (*remove_all)(void *);
    int (*quality)(void *), (*strength)(void *);
    int (*pid_close)(void *);
    void (*pump_close)(void *);
    int (*get_data)(void *, const void **, U *);
    int (*read_complete)(void *, U);
    void *(*pid_open)(void *, U, const void *);
    int (*add_pid)(void *, void *, const void *);
    void (*open_defaults)(void *), (*pid_defaults)(void *), (*add_defaults)(void *);
} V;

static int vendor_ready;

static U crc32_mpeg(const unsigned char *p, size_t n) {
    U crc = 0xffffffffU;
    while (n--) {
        crc ^= (U)*p++ << 24;
        for (int k = 0; k < 8; k++)
            crc = (crc << 1) ^ ((crc & 0x80000000U) ? 0x04c11db7U : 0);
    }
    return crc;
}

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void ring_push(struct sub *s, const unsigned char *pkt) {
    if (s->len + 188 > RING_BYTES) {
        size_t drop = s->len + 188 - RING_BYTES;
        drop -= drop % 188;
        s->head = (s->head + drop) % RING_BYTES;
        s->len -= drop;
        s->drops += drop / 188;
    }
    size_t tail = (s->head + s->len) % RING_BYTES;
    size_t first = RING_BYTES - tail;
    if (first > 188) first = 188;
    memcpy(s->ring + tail, pkt, first);
    if (first < 188) memcpy(s->ring, pkt + first, 188 - first);
    s->len += 188;
}

/* One-program PAT, TSID/version preserved, CRC recomputed. */
static void rewrite_pat(unsigned char *q, struct sub *s) {
    unsigned at = 4;
    unsigned afc = (q[3] >> 4) & 3;
    if (afc & 2) at += 1 + q[4];
    if (at >= 188 || at + 1 + q[at] >= 188) return;
    at += 1 + q[at];
    if (q[at] != 0 || at + 8 > 188) return;
    unsigned char sec[16] = {0, 0xb0, 13, q[at + 3], q[at + 4], q[at + 5],
                             0, 0, 0, 0, 0, 0, 0, 0, 0, 0};
    sec[8] = (unsigned char)(s->sid >> 8);
    sec[9] = (unsigned char)s->sid;
    sec[10] = (unsigned char)(0xe0 | (s->pmt >> 8));
    sec[11] = (unsigned char)s->pmt;
    U crc = crc32_mpeg(sec, 12);
    for (int i = 0; i < 4; i++) sec[12 + i] = (unsigned char)(crc >> (24 - i * 8));
    memset(q, 0xff, 188);
    q[0] = 0x47; q[1] = 0x40; q[2] = 0; q[3] = (unsigned char)(0x10 | (s->cc++ & 15)); q[4] = 0;
    memcpy(q + 5, sec, sizeof sec);
}

/* Stream types that carry pictures, so a decoder cannot start mid-GOP. */
static int stream_is_video(unsigned st) {
    return st == 0x01 || st == 0x02 || st == 0x10 || st == 0x1b || st == 0x24 || st == 0x42;
}

/* Stream types a player can act on. Anything else — DSM-CC data carousels
 * (0x0B/0x0C), SL/FlexMux (0x12), private sections (0x05) — is unfilterable by
 * ffprobe, and Jellyfin's probe walks every PMT entry and dereferences a
 * nullable aspect ratio on those, throwing "Nullable object must have a value".
 * With no MediaInfo it abandons direct play and falls back to -analyzeduration
 * 3s -probesize 1G, which is what a 30 s cold start actually is. Mirrors
 * hdfrd's allow-list so both stream paths agree. */
static int stream_playable(unsigned st) {
    switch (st) {
    case 0x01: case 0x02: case 0x1b: case 0x24:            /* video */
    case 0x03: case 0x04: case 0x0f: case 0x11:            /* audio */
    case 0x06: case 0x81: case 0x82: case 0x86: case 0x87: /* private PES */
        return 1;
    }
    return 0;
}

/* Rewrite our service's PMT in place, dropping unplayable entries, and record
 * the surviving ES pids on the subscriber so the dropped ones are never
 * forwarded. A PMT too large to fit in one packet is left untouched (the
 * filter list is still pruned). */
static int prune_pmt(unsigned char *q, unsigned at, struct sub *s) {
    unsigned char *sec = q + at;
    unsigned L = ((sec[1] & 0x0f) << 8) | sec[2];
    unsigned pil = ((sec[10] & 0x0f) << 8) | sec[11];
    unsigned hdr = 12 + pil, end = L - 1;
    unsigned char out[184];
    if (hdr + 5 > sizeof out) return 0;
    memcpy(out, sec, hdr);
    unsigned w = hdr, o = hdr, dropped = 0;
    s->nes = 0;
    while (o + 5 <= end && at + o + 5 < 188) {
        unsigned st = sec[o];
        unsigned el = ((sec[o + 3] & 0x0f) << 8) | sec[o + 4];
        if (o + 5 + el > end + 1) break;
        unsigned ep = ((sec[o + 1] & 0x1f) << 8) | sec[o + 2];
        if (stream_playable(st)) {
            memcpy(out + w, sec + o, 5 + el);
            w += 5 + el;
            if (s->nes < MAX_ES) { s->es[s->nes] = ep; s->st[s->nes] = (unsigned char)st; s->nes++; }
            /* A PID the pump was never told to open can never be delivered, and
             * that failure is invisible on the wire: the client just gets PSI. */
            if (!s->missing_logged && s->sess) {
                int have_it = 0;
                for (int k = 0; k < s->sess->np; k++)
                    if ((unsigned)s->sess->pids[k] == ep) { have_it = 1; break; }
                if (!have_it) {
                    fprintf(stderr, "SESSION_MISSING_PID freq=%u sid=%u pid=%u (pump has %d pids)\n",
                            s->sess->freq, s->sid, ep, s->sess->np);
                    s->missing_logged = 1;
                }
            }
        } else {
            dropped = 1;
        }
        o += 5 + el;
    }
    if (!dropped || at + w + 4 > 188) return 0;
    unsigned nl = (w - 3) + 4;                 /* everything after section_length */
    out[1] = (unsigned char)(0xb0 | ((nl >> 8) & 0x0f));
    out[2] = (unsigned char)nl;
    U crc = crc32_mpeg(out, w);
    out[w] = (unsigned char)(crc >> 24);
    out[w + 1] = (unsigned char)(crc >> 16);
    out[w + 2] = (unsigned char)(crc >> 8);
    out[w + 3] = (unsigned char)crc;
    memset(sec, 0xff, 188 - at);
    memcpy(sec, out, w + 4);
    return 1;
}

/* Track our service's PMT and ES pids; true if this packet belongs to it. */
static int sub_accept(struct sub *s, unsigned char *q) {
    if (!s->sid) return 1;
    if (q[0] != 0x47) return 0;
    unsigned pid = ((unsigned)(q[1] & 0x1f) << 8) | q[2];
    if (pid == 0) {
        if (!(q[1] & 0x40)) return 0;               /* start of section only */
        unsigned at = 4, afc = (q[3] >> 4) & 3;
        if (afc & 2) at += 1 + q[4];
        if (at + 1 + q[at] >= 188) return 0;
        at += 1 + q[at];
        if (q[at] != 0) return 0;
        unsigned n = (((q[at + 1] & 0x0f) << 8) | q[at + 2]) - 9;
        for (unsigned o = 8; o + 4 <= 8 + n && at + o + 4 <= 188; o += 4) {
            unsigned pn = (q[at + o] << 8) | q[at + o + 1];
            if (pn == s->sid) {
                s->pmt = ((q[at + o + 2] & 0x1f) << 8) | q[at + o + 3];
                break;
            }
        }
        if (!s->pmt) return 0;
        rewrite_pat(q, s);
        return 1;
    }
    if (pid == s->pmt) {
        if ((q[1] & 0x40) && !(q[1] & 0x80)) {
            unsigned at = 4, afc = (q[3] >> 4) & 3;
            if (afc & 2) at += 1 + q[4];
            at += 1 + q[at];
            if (q[at] == 0x02 && at + 12 < 188) {
                prune_pmt(q, at, s);
            }
        }
        return 1;
    }
    for (int i = 0; i < s->nes; i++) {
        if (s->es[i] != pid) continue;
        /* Join at a random access point, never mid-GOP: a decoder handed a
         * slice without its SPS/PPS shows nothing until the next IDR, which is
         * what makes HD channels look stalled. PSI above is still forwarded
         * immediately so the stream is self-describing from the first byte.
         * Audio and teletext are independently decodable, so gating them only
         * discards good frames and leaves the first of each truncated — the
         * gate applies to video ES only. */
        if (s->wait_key && stream_is_video(s->st[i])) {
            unsigned afc2 = (q[3] >> 4) & 3;
            int rai = (q[1] & 0x40) && (afc2 & 2) && q[4] >= 1 && (q[5] & 0x40);
            struct timespec ts;
            clock_gettime(CLOCK_MONOTONIC, &ts);
            long long now = (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
            /* Not every service sets random_access_indicator (SBS HD does not),
             * so read the PES instead. Look for an IDR slice (NAL 5) or for the
             * SPS (NAL 7) that an intra-refresh encoder repeats at each keyframe
             * boundary — the SBS mux sends SPS+PPS every ~1.1 s and *never* an
             * IDR, so waiting for NAL 5 alone only ever ended on the timer, and
             * the resulting mid-GOP join produced reference-frame errors. */
            if (!rai && (q[1] & 0x40)) {
                unsigned p = 4;
                if (afc2 & 2) p += 1 + q[4];
                for (unsigned k = 0; k + 4 < 60 && p + k + 4 < 188; k++) {
                    if (q[p+k] == 0 && q[p+k+1] == 0 && q[p+k+2] == 1) {
                        unsigned t = q[p+k+3] & 0x1f;
                        if (t == 5 || t == 7) { rai = 1; break; }
                        k += 3;
                    }
                }
            }
            if (!rai && now - s->attached_ms < 2500) return 0;
            s->wait_key = 0;
            /* The gate release is the first video packet this viewer can
             * decode, so it is the honest "picture starts here" timestamp:
             * measuring it in the client cannot separate a slow tune from the
             * player's own buffering, and attributing a stall needs both.
             * Only recorded here: this runs under the session lock, and a
             * fprintf to flash under that lock would stall the pump. The
             * subscriber thread writes the line out. */
            s->first_ms = now - s->attached_ms;
            s->first_gated = rai ? 1 : 0;
        }
        return 1;
    }
    return 0;
}

static int open_pids_all(void *parser, void *pump, void *ps, void *as,
                         unsigned *pids, unsigned n, unsigned *opened) {
    *opened = 0;
    for (unsigned i = 0; i < n; i++) {
        void *h = V.pid_open(parser, pids[i], ps);
        if (!h) return -1;
        if (V.add_pid(pump, h, as)) { V.pid_close(h); return -1; }
        (*opened)++;
    }
    return 0;
}

/* The three-phase walk re-adds the PMT pids in phase 2 (discover() only dedupes
 * against the slice it owns), so the filled list carries duplicates. Opening a
 * second PidChannel for the same PID wastes the pump's PID budget and can leave
 * the service starved, so collapse the list before handing it over. */
static unsigned dedupe(unsigned *pids, unsigned n) {
    unsigned out = 0;
    for (unsigned i = 0; i < n; i++) {
        int seen = 0;
        for (unsigned k = 0; k < out; k++) if (pids[k] == pids[i]) { seen = 1; break; }
        if (!seen) pids[out++] = pids[i];
    }
    return out;
}

/* ES pids for every PMT in the buffer, using the PMT pids the PAT already gave
 * us. Phase 2 must not re-derive the PMT list from the buffer: the PAT repeats
 * far more slowly than the PMTs, so a window that holds all the PMTs can easily
 * hold no PAT at all - that silently yielded an empty ES set for the whole
 * session. Duplicates are left for the caller's dedupe(). */
static unsigned discover_es(unsigned char *buf, unsigned avail,
                            const unsigned *pmt, unsigned npmt,
                            unsigned *out, unsigned max, unsigned *es_count) {
    unsigned n = 0, es_seen = 0;
    for (unsigned off = 0; off + 188 <= avail; off += 188) {
        unsigned char *q = buf + off;
        if (q[0] != 0x47 || !(q[1] & 0x40) || (q[1] & 0x80)) continue;
        unsigned pid = ((unsigned)(q[1] & 0x1f) << 8) | q[2];
        int is_pmt = 0;
        for (unsigned k = 0; k < npmt; k++) if (pmt[k] == pid) { is_pmt = 1; break; }
        if (!is_pmt) continue;
        unsigned at = 4, afc = (q[3] >> 4) & 3;
        if (afc & 2) at += 1 + q[4];
        if (at + 1 >= 188 || at + 1 + q[at] >= 188) continue;
        at += 1 + q[at];
        if (q[at] != 0x02) continue;
        unsigned pil = ((q[at + 10] & 0x0f) << 8) | q[at + 11];
        unsigned end = (((q[at + 1] & 0x0f) << 8) | q[at + 2]) - 1;
        for (unsigned o = 12 + pil; o + 5 <= end && at + o + 4 < 188; ) {
            unsigned es = ((q[at + o + 1] & 0x1f) << 8) | q[at + o + 2];
            int seen = 0;
            for (unsigned k = 0; k < n; k++) if (out[k] == es) seen = 1;
            if (!seen) { if (n < max) out[n++] = es; es_seen++; }
            o += 5 + (((q[at + o + 3] & 0x0f) << 8) | q[at + o + 4]);
        }
    }
    if (es_count) *es_count = es_seen;
    return n;
}

/* PAT -> PMT -> ES walk, used once per session to size the PID set. */
static unsigned discover(unsigned char *buf, unsigned avail, unsigned *pids, unsigned max,
                         unsigned *es_count) {
    unsigned n = 0;
    unsigned es_seen = 0;
    /* Pass 1: PAT gives the PMT pid of every programme. */
    for (unsigned off = 0; off + 188 <= avail; off += 188) {
        unsigned char *q = buf + off;
        if (q[0] != 0x47 || !(q[1] & 0x40)) continue;
        if ((((unsigned)(q[1] & 0x1f)) << 8 | q[2]) != 0) continue;
        unsigned at = 4, afc = (q[3] >> 4) & 3;
        if (afc & 2) at += 1 + q[4];
        if (at + 1 + q[at] >= 188) continue;
        at += 1 + q[at];
        if (q[at] != 0) continue;
        unsigned cnt = (((q[at + 1] & 0x0f) << 8) | q[at + 2]) - 9;
        for (unsigned o = 8; o + 4 <= 8 + cnt && at + o + 4 <= 188; o += 4) {
            unsigned pn = (q[at + o] << 8) | q[at + o + 1];
            unsigned pmt = ((q[at + o + 2] & 0x1f) << 8) | q[at + o + 3];
            if (!pn || !pmt) continue;
            int seen = 0;
            for (unsigned k = 0; k < n; k++) if (pids[k] == pmt) seen = 1;
            if (!seen && n < max) pids[n++] = pmt;
        }
    }
    unsigned npmt = n;
    /* Pass 2: each PMT lists its elementary streams. */
    for (unsigned off = 0; off + 188 <= avail; off += 188) {
        unsigned char *q = buf + off;
        if (q[0] != 0x47 || !(q[1] & 0x40) || (q[1] & 0x80)) continue;
        unsigned pid = ((unsigned)(q[1] & 0x1f) << 8) | q[2];
        int is_pmt = 0;
        for (unsigned k = 0; k < npmt; k++) if (pids[k] == pid) is_pmt = 1;
        if (!is_pmt) continue;
        unsigned at = 4, afc = (q[3] >> 4) & 3;
        if (afc & 2) at += 1 + q[4];
        if (at + 1 >= 188 || at + 1 + q[at] >= 188) continue;
        at += 1 + q[at];
        if (q[at] != 0x02) continue;
        unsigned pil = ((q[at + 10] & 0x0f) << 8) | q[at + 11];
        unsigned end = (((q[at + 1] & 0x0f) << 8) | q[at + 2]) - 1;
        for (unsigned o = 12 + pil; o + 5 <= end && at + o + 4 < 188; ) {
            unsigned es = ((q[at + o + 1] & 0x1f) << 8) | q[at + o + 2];
            int seen = 0;
            for (unsigned k = 0; k < n; k++) if (pids[k] == es) seen = 1;
            if (!seen && n < max) pids[n++] = es;
            if (!seen) es_seen++;
            o += 5 + (((q[at + o + 3] & 0x0f) << 8) | q[at + o + 4]);
        }
    }
    if (es_count) *es_count = es_seen;
    return n;
}

/* Resolve the vendor entry points once; every thread shares them. */
static int resolve_vendor(void) {
#define RV(f, n) do { *(void **)(&V.f) = sym(n); if (!V.f) return -1; } while (0)
    RV(init, "DTV_frontend_init");
    RV(module, "DTV_frontend_GetTunerModule");
    RV(tune, "DTV_frontend_Tune");
    RV(lock, "DTV_frontend_GetLockStatus");
    /* Optional: present on this firmware (verified 2026-12-13, values 0-1000),
     * absent or inert on a sibling SDK must not stop the pump from serving. */
    *(void **)(&V.quality)  = sym("DTV_frontend_GetQuality");
    *(void **)(&V.strength) = sym("DTV_frontend_GetStrength");
    RV(connect, "DTV_frontend_ConnectParserBand");
    RV(pump_open, "NEXUS_Recpump_Open");
    RV(get_settings, "NEXUS_Recpump_GetSettings");
    RV(set_settings, "NEXUS_Recpump_SetSettings");
    RV(start, "NEXUS_Recpump_Start");
    RV(stop, "NEXUS_Recpump_Stop");
    RV(remove_all, "NEXUS_Recpump_RemoveAllPidChannels");
    RV(pid_close, "NEXUS_PidChannel_Close");
    RV(pump_close, "NEXUS_Recpump_Close");
    RV(get_data, "NEXUS_Recpump_GetDataBuffer");
    RV(read_complete, "NEXUS_Recpump_DataReadComplete");
    RV(pid_open, "NEXUS_PidChannel_Open");
    RV(add_pid, "NEXUS_Recpump_AddPidChannel");
    RV(open_defaults, "NEXUS_Recpump_GetDefaultOpenSettings");
    RV(pid_defaults, "NEXUS_PidChannel_GetDefaultSettings");
    RV(add_defaults, "NEXUS_Recpump_GetDefaultAddPidChannelSettings");
#undef RV
    vendor_ready = 1;
    return 0;
}

static void http_client(int fd);

static void *client_tramp(void *arg) {
    http_client((int)(intptr_t)arg);
    return NULL;
}

enum { DRAIN_PAT, DRAIN_ES };

/* How many of the PMT pids the PAT named have produced a PMT section yet?
 * Phase 2 must wait for *all* of them: stopping at the first PMT that carries a
 * stream leaves the pump with a partial PID set, so every other programme on
 * the multiplex is served PSI and nothing else. */
static unsigned pmts_seen(const unsigned char *buf, unsigned avail,
                          const unsigned *pmt, unsigned npmt) {
    unsigned seen = 0;
    for (unsigned i = 0; i < npmt; i++) {
        for (unsigned off = 0; off + 188 <= avail; off += 188) {
            const unsigned char *q = buf + off;
            if (q[0] != 0x47 || !(q[1] & 0x40) || (q[1] & 0x80)) continue;
            if ((((unsigned)(q[1] & 0x1f)) << 8 | q[2]) != pmt[i]) continue;
            unsigned at = 4, afc = (q[3] >> 4) & 3;
            if (afc & 2) at += 1 + q[4];
            if (at + 1 >= 188 || at + 1 + q[at] >= 188) continue;
            at += 1 + q[at];
            if (q[at] == 0x02) { seen++; break; }
        }
    }
    return seen;
}

/* Read the pump into acc until the wanted sections arrive (or the window
 * closes). Buffers are only packet-aligned after the carry logic, so callers
 * parse from offset 0 of acc and tolerate partial packets at the end. */
static void drain(void *pump, unsigned char *acc, unsigned cap, unsigned *have,
                  int ms, int mode, const unsigned *want, unsigned nwant) {
    struct timespec t0, now;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    for (;;) {
        clock_gettime(CLOCK_MONOTONIC, &now);
        long el = (now.tv_sec - t0.tv_sec) * 1000 + (now.tv_nsec - t0.tv_nsec) / 1000000;
        if (el >= ms) return;
        const void *buf = NULL; U got = 0;
        if (V.get_data(pump, &buf, &got) || !buf || !got) { usleep(3000); continue; }
        U keep = got;
        if (*have + keep > cap) keep = cap - *have;
        if (keep) { memcpy(acc + *have, buf, keep); *have += keep; }
        V.read_complete(pump, got);
        if (mode == DRAIN_PAT) {
            for (unsigned off = 0; off + 188 <= *have; off += 188)
                if (acc[off] == 0x47 &&
                    ((((unsigned)(acc[off + 1] & 0x1f)) << 8) | acc[off + 2]) == 0 &&
                    (acc[off + 1] & 0x40)) return;
        } else if (nwant) {
            if (pmts_seen(acc, *have, want, nwant) >= nwant) return;
        } else {
            /* No PMT list to wait for: fall back to "any ES at all". */
            unsigned scratch[96], es = 0;
            discover(acc, *have, scratch, 90, &es);
            if (es) return;
        }
    }
}

/* A session that cannot start must not hold its slot: fail, wake the waiting
 * subscribers so their handlers can release, and let the refcount free it. */
static void session_abort(struct session *s) {
    pthread_mutex_lock(&s->mu);
    s->state = 3;
    s->stop = 1;
    for (int k = 0; k < s->nsubs; k++)
        if (s->subs[k]) s->subs[k]->live = 0;
    pthread_mutex_unlock(&s->mu);
}

#define SFAIL(stage) do { \
        fprintf(stderr, "SESSION_FAIL freq=%u stage=%s\n", s->freq, stage); \
        session_abort(s); return NULL; \
    } while (0)

static void *session_thread(void *arg) {
    struct session *s = arg;
    unsigned *m = V.module(s->index);
    if (!m) SFAIL("module");
    m[FE_FREQ / 4] = s->freq;
    m[FE_BW / 4] = s->bw;
    if (V.tune(m)) SFAIL("tune");
    int locked = 0;
    for (int i = 0; i < 6 && !locked && !s->stop; i++) {
        int v = V.lock(m);
        if (v == 1) locked = 1;
        else if (v < 0) break;
        else usleep(300000);
    }
    if (!locked) SFAIL("lock");
    void *parser = (void *)m[FE_PARSER / 4];
    if (!parser) SFAIL("parser-null");
    if (V.connect(m, parser)) SFAIL("connect");

    U os[1024] = {0}, ps[1024] = {0}, as[1024] = {0}, settings[1024] = {0};
    V.open_defaults(os); os[2] = 1024 * 1024;
    V.pid_defaults(ps); V.add_defaults(as);
    void *pump = V.pump_open(0xfefefefeU, os);
    if (!pump) SFAIL("pump_open");
    V.get_settings(pump, settings);
    pump_set_callbacks(pump, settings);
    if (V.set_settings(pump, settings)) { V.pump_close(pump); SFAIL("set_settings"); }

    /* Discovery pass: PSI first, learn the PMTs, then open everything. */
    unsigned pids[96];
    unsigned np = 0;
    unsigned base[] = {0, 16, 17, 18, 20};
    for (unsigned i = 0; i < 5; i++) pids[np++] = base[i];
    unsigned opened = 0;
    if (open_pids_all(parser, pump, ps, as, pids, np, &opened)) { V.pump_close(pump); SFAIL("open_pids"); }
    if (V.start(pump)) { V.pump_close(pump); SFAIL("start"); }
    unsigned char *acc = malloc(4 * 1024 * 1024);
    if (!acc) { V.pump_close(pump); SFAIL("malloc"); }

    /* Phase 1: PAT only. PMTs are not in the filter yet, so read the PAT, then
     * open the PMT pids it names. */
    unsigned have = 0;
    drain(pump, acc, 4 * 1024 * 1024, &have, 6000, DRAIN_PAT, NULL, 0);
    unsigned es_found = 0;
    np += discover(acc, have, pids + np, 90 - np, &es_found);
    np = dedupe(pids, np);
    /* pids[0..4] are the base PSI pids; everything after them came from the PAT
     * and is a PMT pid that phase 2 has to see. */
    unsigned npmt = np > 5 ? np - 5 : 0;    /* PMT pids the multiplex advertises */
    V.stop(pump);
    V.remove_all(pump);
    if (open_pids_all(parser, pump, ps, as, pids, np, &opened)) {
        free(acc); V.pump_close(pump); SFAIL("open_pids2");
    }
    if (V.start(pump)) { free(acc); V.pump_close(pump); SFAIL("start2"); }

    /* Phase 2: now the PMTs arrive, so their ES pids can be opened. Wait for
     * every PMT the PAT named, not just the first one carrying a stream. */
    have = 0;
    drain(pump, acc, 4 * 1024 * 1024, &have, 4000, DRAIN_ES, pids + 5, npmt);
    if (npmt)
        np += discover_es(acc, have, pids + 5, npmt, pids + np, 90 - np, &es_found);
    else
        np += discover(acc, have, pids + np, 90 - np, &es_found);
    np = dedupe(pids, np);
    fprintf(stderr, "SESSION_PSI freq=%u pmt_pids=%u pmts_seen=%u es=%u total_pids=%u\n",
            s->freq, npmt, npmt ? pmts_seen(acc, have, pids + 5, npmt) : 0, es_found, np);
    V.stop(pump);
    V.remove_all(pump);
    if (open_pids_all(parser, pump, ps, as, pids, np, &opened)) {
        free(acc); V.pump_close(pump); SFAIL("open_pids3");
    }
    s->pid_limit = np >= 90;
    if (V.start(pump)) { free(acc); V.pump_close(pump); SFAIL("start3"); }
    free(acc);
    s->np = (int)np;
    for (unsigned i = 0; i < np && i < 96; i++) s->pids[i] = pids[i];

    unsigned char carry[188];
    unsigned chave = 0;
    s->module = m;
    s->sig_lock = 1;
    s->sig_quality = -1;
    s->sig_strength = -1;
    pthread_mutex_lock(&s->mu); s->state = 2; pthread_mutex_unlock(&s->mu);
    fprintf(stderr, "SESSION_LIVE freq=%u bw=%u tuner=%d pids=%u\n",
            s->freq, s->bw, s->index, np);

    /* A multiplex never goes quiet: PSI alone repeats several times a second.
     * If the pump yields nothing for this long the tuner is gone (lost lock,
     * stolen frontend, dead pump) and the session must fail instead of holding
     * the slot and the refcount forever. */
    long long last_data = now_ms();
    long long sig_at = 0;
    long long beat = 0;
    unsigned long long beat_bytes = 0;
    while (!s->stop) {
        const void *buf = NULL; U got = 0;
        if (V.get_data(pump, &buf, &got)) break;
        if (!got) {
            if (now_ms() - last_data > 20000) {
                fprintf(stderr, "SESSION_STALLED freq=%u bw=%u tuner=%d reg_freq=%u lock=%d after %llu bytes\n",
                        s->freq, s->bw, s->index, m[FE_FREQ / 4], V.lock(m), s->bytes);
                session_abort(s);
                break;
            }
            usleep(2000);
            continue;
        }
        last_data = now_ms();
        if (!buf || got > 1024 * 1024) break;
        if (last_data - sig_at >= 1000) {
            /* Read-only register sample next to the tune path, never in the
             * status handler. Lock is the gate: quality/strength are only
             * meaningful while locked, so they are reported as -1 otherwise. */
            sig_at = last_data;
            int lk = V.lock(m);
            s->sig_lock = lk;
            if (lk == 1 && V.quality)  s->sig_quality  = V.quality(m);
            if (lk == 1 && V.strength) s->sig_strength = V.strength(m);
        }
        const unsigned char *p = buf;
        s->bytes += got;
        {
            /* Only speak up when a session is producing far less than a mux
             * should (a whole mux is >15 Mbit/s, so 5 s is megabytes): the
             * healthy case stays quiet instead of filling flash with a log. */
            if (last_data - beat >= 5000) {
                beat = last_data;
                if (s->bytes - beat_bytes < 1000000)
                    fprintf(stderr, "SESSION_BEAT freq=%u tuner=%d reg_freq=%u lock=%d bytes=%llu\n",
                            s->freq, s->index, m[FE_FREQ / 4], V.lock(m), s->bytes);
                beat_bytes = s->bytes;
            }
        }
        pthread_mutex_lock(&s->mu);
        for (U i = 0; i < got; i++) {
            carry[chave++] = p[i];
            if (chave < 188) continue;
            chave = 0;
            if (carry[0] != 0x47) continue;
            for (int k = 0; k < s->nsubs; k++) {
                struct sub *sb = s->subs[k];
                if (!sb || !sb->live) continue;
                unsigned char copy[188];
                memcpy(copy, carry, 188);
                if (sub_accept(sb, copy)) { ring_push(sb, copy); sb->bytes += 188; }
            }
        }
        pthread_mutex_unlock(&s->mu);
        V.read_complete(pump, got);
    }
    V.stop(pump);
    V.remove_all(pump);
    V.pump_close(pump);
    pthread_mutex_lock(&s->mu); s->state = 3; pthread_mutex_unlock(&s->mu);
    return NULL;
}

static void *sub_thread(void *arg) {
    struct sub *sb = arg;
    struct session *s = sb->sess;
    const char *hdr = "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\n"
                      "Cache-Control: no-store\r\nConnection: close\r\n\r\n";
    send(sb->fd, hdr, strlen(hdr), MSG_NOSIGNAL);
    unsigned char out[65536];
    int idle = 0;
    while (sb->live && !s->stop) {
        if (sb->first_ms && !sb->first_logged) {
            sb->first_logged = 1;
            fprintf(stderr, "SUB_FIRSTVIDEO freq=%u sid=%u ms=%lld warm=%d gated=%d\n",
                    s->freq, sb->sid, sb->first_ms, sb->warm, sb->first_gated);
        }
        pthread_mutex_lock(&s->mu);
        size_t n = sb->len;
        if (n > sizeof out) n = sizeof out - (sizeof out % 188);
        else n -= n % 188;
        for (size_t i = 0; i < n; i++) {
            out[i] = sb->ring[(sb->head + i) % RING_BYTES];
        }
        if (n) { sb->head = (sb->head + n) % RING_BYTES; sb->len -= n; }
        pthread_mutex_unlock(&s->mu);
        if (!n) {
            /* Nothing to send, so send() cannot tell us the client is gone —
             * and a stalled pump never gives us anything to send. Peek now and
             * then: recv() returns 0 at FIN, so the subscriber (and with it the
             * tuner) is released even when no byte ever flows again. */
            if (++idle >= 100) {
                idle = 0;
                char c;
                ssize_t r = recv(sb->fd, &c, 1, MSG_PEEK | MSG_DONTWAIT);
                if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
                    sb->live = 0;
                    break;
                }
            }
            usleep(2000);
            continue;
        }
        idle = 0;
        size_t off = 0;
        while (off < n && sb->live) {
            ssize_t w = send(sb->fd, out + off, n - off, MSG_NOSIGNAL | MSG_DONTWAIT);
            if (w > 0) { off += (size_t)w; continue; }
            if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) { usleep(1000); continue; }
            sb->live = 0;
        }
    }
    return NULL;
}

static struct sub *attach_sub(struct session *s, int fd, unsigned sid) {
    pthread_mutex_lock(&s->mu);
    if (s->nsubs >= MAX_SUBS) { pthread_mutex_unlock(&s->mu); return NULL; }
    struct sub *sb = calloc(1, sizeof *sb);
    if (!sb) { pthread_mutex_unlock(&s->mu); return NULL; }
    sb->ring = malloc(RING_BYTES);
    if (!sb->ring) { free(sb); pthread_mutex_unlock(&s->mu); return NULL; }
    sb->fd = fd; sb->sid = sid; sb->live = 1; sb->sess = s;
    sb->wait_key = sid != 0;
    sb->attached_ms = now_ms();
    /* Taking the session while nobody else holds it is the warm hold being
     * used, or the single subscriber of a fresh tune. Either way the pending
     * timer must lose its claim: bumping the generation is what cancels it. */
    sb->warm = s->idle_since != 0;
    s->warm_gen++;
    s->idle_since = 0;
    s->subs[s->nsubs++] = sb;
    s->refs++;
    int subs = s->nsubs, refs = s->refs;
    pthread_create(&sb->th, NULL, sub_thread, sb);
    pthread_mutex_unlock(&s->mu);
    fprintf(stderr, "SUB_ATTACH freq=%u sid=%u warm=%d subs=%d refs=%d\n",
            s->freq, sid, sb->warm, subs, refs);
    return sb;
}

/* ---- warm hold: retire, expire, evict ------------------------------------ */

/* Stop, join and free a session that is already out of the registry with no
 * subscribers. Exactly one caller may retire a given session, and taking it out
 * of the registry (under reg_mu) is what makes that unambiguous. */
static void session_retire(struct session *s) {
    pthread_join(s->th, NULL);
    pthread_mutex_destroy(&s->mu);
    free(s);
}

static void *retire_tramp(void *p) { session_retire(p); return NULL; }

/* Close a session that no longer has subscribers: out of the registry, pump
 * stopped, struct reaped by a detached thread so the caller is never blocked
 * joining a pump thread. Caller holds reg_mu. Returns 1 if it closed it; 0 if
 * the session is already gone or someone attached in the meantime. */
static int session_close_locked(struct session *s, const char *why, long long idle_ms) {
    int slot = -1;
    pthread_mutex_lock(&s->mu);
    for (int i = 0; i < MAX_SESSIONS; i++) if (sessions[i] == s) { slot = i; break; }
    if (slot < 0 || s->refs > 0) { pthread_mutex_unlock(&s->mu); return 0; }
    sessions[slot] = NULL;
    s->stop = 1;
    s->warm_gen++;                  /* any pending warm timer loses its claim */
    unsigned freq = s->freq;
    pthread_mutex_unlock(&s->mu);
    if (why) fprintf(stderr, "SESSION_CLOSED freq=%u reason=%s idle_ms=%lld\n", freq, why, idle_ms);
    else     fprintf(stderr, "SESSION_CLOSED freq=%u\n", freq);
    pthread_t th;
    if (!pthread_create(&th, NULL, retire_tramp, s)) pthread_detach(th);
    return 1;
}

struct warm_arg {
    struct session *s;
    int gen;
    long long deadline;
};

static void *warm_thread(void *arg);

/* Hold a multiplex that just lost its last viewer for warm_secs, then release
 * it. Anything that takes the session back (a new subscriber bumps warm_gen)
 * or closes it by another path cancels this timer. */
static void warm_arm(struct session *s, int gen) {
    struct warm_arg *wa = malloc(sizeof *wa);
    if (!wa) return;
    wa->s = s;
    wa->gen = gen;
    wa->deadline = now_ms() + (long long)warm_secs * 1000;
    pthread_t th;
    if (pthread_create(&th, NULL, warm_thread, wa)) free(wa);
    else pthread_detach(th);
}

static void *warm_thread(void *arg) {
    struct warm_arg *wa = arg;
    struct session *s = wa->s;
    int gen = wa->gen;
    long long deadline = wa->deadline;
    free(wa);
    for (;;) {
        long long left = deadline - now_ms();
        if (left <= 0) break;
        if (left > 250) left = 250;     /* sliced, so take-back is noticed early */
        usleep((useconds_t)left * 1000);
        pthread_mutex_lock(&s->mu);
        int keep = s->warm_gen == gen && s->refs == 0;
        int dead = s->stop;
        pthread_mutex_unlock(&s->mu);
        if (!keep) return NULL;         /* a viewer took it, or another path closed it */
        if (dead) break;                /* the pump failed while warm: free the slot */
    }
    pthread_mutex_lock(&reg_mu);
    pthread_mutex_lock(&s->mu);
    long long idle = s->idle_since ? now_ms() - s->idle_since : 0;
    pthread_mutex_unlock(&s->mu);
    session_close_locked(s, "warm-expired", idle);
    pthread_mutex_unlock(&reg_mu);
    return NULL;
}

static void send_status(int fd) {
    char b[16384];
    int at = snprintf(b, sizeof b, "{\"sessions\":[");
    pthread_mutex_lock(&reg_mu);
    for (int i = 0; i < MAX_SESSIONS; i++) {
        struct session *s = sessions[i];
        if (!s) continue;
        at += snprintf(b + at, sizeof b - at,
                       "%s{\"freq\":%u,\"bw\":%u,\"tuner\":%d,\"refs\":%d,"
                       "\"warm\":%d,\"idle_ms\":%lld,"
                       "\"state\":\"%s\",\"lock\":%d,\"quality\":%d,\"strength\":%d,"
                       "\"pid_limit\":%d,\"subs\":[",
                       at > 18 ? "," : "", s->freq, s->bw, s->index, s->refs,
                       s->state == 2 && s->refs == 0 ? 1 : 0,
                       s->idle_since ? now_ms() - s->idle_since : 0LL,
                       s->state == 2 ? "live" : s->state == 3 ? "failed" : "tuning",
                       s->sig_lock, s->sig_quality, s->sig_strength,
                       s->pid_limit);
        for (int k = 0; k < s->nsubs && at < (int)sizeof b - 120; k++) {
            struct sub *sb = s->subs[k];
            at += snprintf(b + at, sizeof b - at,
                           "%s{\"sid\":%u,\"pmt\":%u,\"es\":%d,\"es_pids\":[",
                           k ? "," : "", sb->sid, sb->pmt, sb->nes);
            for (int e = 0; e < sb->nes && at < (int)sizeof b - 40; e++)
                at += snprintf(b + at, sizeof b - at, "%s%u", e ? "," : "", sb->es[e]);
            at += snprintf(b + at, sizeof b - at,
                           "],\"bytes\":%llu,\"drops\":%llu}", sb->bytes, sb->drops);
        }
        at += snprintf(b + at, sizeof b - at, "],\"n_pids\":%d,\"pids\":[", s->np);
        for (int e = 0; e < s->np && at < (int)sizeof b - 40; e++)
            at += snprintf(b + at, sizeof b - at, "%s%u", e ? "," : "", s->pids[e]);
        at += snprintf(b + at, sizeof b - at, "]}");
    }
    pthread_mutex_unlock(&reg_mu);
    at += snprintf(b + at, sizeof b - at, "]}\n");
    char hdr[256];
    int hn = snprintf(hdr, sizeof hdr,
                      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                      "Content-Length: %d\r\nConnection: close\r\n\r\n", at);
    send(fd, hdr, (size_t)hn, MSG_NOSIGNAL);
    send(fd, b, (size_t)at, MSG_NOSIGNAL);
}

/* ---- signal sweep -------------------------------------------------------- */

/* A sweep must run *inside* this process: a second process blocks in
 * DTV_frontend_init while --serve is up (measured 2026-12-13), because the
 * vendor frontend stack is initialised once per process. Module 1 belongs to
 * the vendor's own live view (see MAX_SESSIONS), so sweeps use a session tuner
 * slot and refuse while a stream holds it. */
static pthread_mutex_t probe_mu = PTHREAD_MUTEX_INITIALIZER;

static void probe_signal(int fd, unsigned freq, unsigned bw, unsigned index) {
    char b[512];
    int at;
    if (!V.module || !V.tune || !V.lock) {
        const char *m = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 16\r\n\r\nvendor incomplete\n";
        send(fd, m, strlen(m), MSG_NOSIGNAL);
        return;
    }
    /* One sweep at a time: two would tune the same module out from under each
     * other and each report the other's frequency. */
    if (pthread_mutex_trylock(&probe_mu)) {
        const char *m = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 12\r\n\r\nsweep busy\n\n";
        send(fd, m, strlen(m), MSG_NOSIGNAL);
        return;
    }
    int busy = 0;
    pthread_mutex_lock(&reg_mu);
    for (int i = 0; i < MAX_SESSIONS; i++)
        if (sessions[i] && sessions[i]->index == (int)index) busy = 1;
    pthread_mutex_unlock(&reg_mu);
    if (busy) {
        pthread_mutex_unlock(&probe_mu);
        const char *m = "HTTP/1.1 409 Conflict\r\nContent-Length: 13\r\n\r\ntuner in use\n\n";
        send(fd, m, strlen(m), MSG_NOSIGNAL);
        return;
    }

    unsigned *m = V.module((int)index);
    int lock = -1, quality = -1, strength = -1;
    if (m) {
        m[FE_FREQ / 4] = freq;
        m[FE_BW / 4] = bw;
        if (!V.tune(m)) {
            for (int i = 0; i < 8 && lock != 1; i++) {
                lock = V.lock(m);
                if (lock < 0) break;
                if (lock != 1) usleep(250000);
            }
            if (lock == 1) {
                /* Three reads, keep the best of each: the first can land while
                 * the demodulator is still settling (seen as 985 -> 1000). */
                for (int i = 0; i < 3; i++) {
                    int q = V.quality ? V.quality(m) : -1;
                    int s = V.strength ? V.strength(m) : -1;
                    if (q > quality) quality = q;
                    if (s > strength) strength = s;
                    usleep(200000);
                }
            }
        }
    }
    pthread_mutex_unlock(&probe_mu);
    at = snprintf(b, sizeof b,
                  "{\"index\":%u,\"freq\":%u,\"bw\":%u,\"lock\":%d,"
                  "\"quality\":%d,\"strength\":%d}\n",
                  index, freq, bw, lock, quality, strength);
    char hdr[256];
    int hn = snprintf(hdr, sizeof hdr,
                      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                      "Content-Length: %d\r\nConnection: close\r\n\r\n", at);
    send(fd, hdr, (size_t)hn, MSG_NOSIGNAL);
    send(fd, b, (size_t)at, MSG_NOSIGNAL);
}

static void http_client(int fd) {
    char req[1024];
    ssize_t n = recv(fd, req, sizeof req - 1, 0);
    if (n <= 0) { close(fd); return; }
    req[n] = 0;
    char *sp = strchr(req, ' ');
    if (!sp) { close(fd); return; }
    char *path = sp + 1;
    char *e = strchr(path, ' ');
    if (e) *e = 0;

    if (!strncmp(path, "/status", 7)) { send_status(fd); close(fd); return; }

    unsigned pfreq = 0, pbw = 0, pindex = HDPUMP_TUNERS;
    if (!strncmp(path, "/probe", 6)) {
        if (sscanf(path, "/probe/%u/%u/%u", &pfreq, &pbw, &pindex) < 2 ||
            !pfreq || (pbw != 6 && pbw != 7 && pbw != 8) || pindex < 2 || pindex > HDPUMP_TUNERS) {
            const char *m = "HTTP/1.1 400 Bad Request\r\nContent-Length: 12\r\n\r\nbad request\n";
            send(fd, m, strlen(m), MSG_NOSIGNAL);
            close(fd);
            return;
        }
        probe_signal(fd, pfreq, pbw, pindex);
        close(fd);
        return;
    }

    unsigned freq = 0, bw = 0, sid = 0;
    int mux = 0;
    if (sscanf(path, "/mux/%u/%u", &freq, &bw) == 2) mux = 1;
    else if (sscanf(path, "/stream/%u/%u/%u", &freq, &bw, &sid) != 3) {
        const char *msg = "HTTP/1.1 404 Not Found\r\nContent-Length: 20\r\n\r\nunknown endpoint\n";
        send(fd, msg, strlen(msg), MSG_NOSIGNAL);
        close(fd);
        return;
    }
    (void)mux;
    if (!freq || (bw != 6 && bw != 7 && bw != 8)) {
        const char *msg = "HTTP/1.1 400 Bad Request\r\nContent-Length: 12\r\n\r\nbad request\n";
        send(fd, msg, strlen(msg), MSG_NOSIGNAL);
        close(fd);
        return;
    }

    struct session *s = NULL;
    struct sub *sb = NULL;
    /* A session whose pump is stopping is not a place to attach: its subscriber
     * thread would see s->stop and end at once, which a client reads as an empty
     * stream ("0 bytes in 2ms"). Wait briefly for its slot to come free instead. */
    for (int attempt = 0; attempt < 40 && !sb; attempt++) {
        s = NULL;
        pthread_mutex_lock(&reg_mu);
        for (int i = 0; i < MAX_SESSIONS; i++)
            if (sessions[i] && sessions[i]->freq == freq && sessions[i]->bw == bw) {
                struct session *c = sessions[i];
                pthread_mutex_lock(&c->mu);
                int usable = !c->stop && c->state != 3;
                pthread_mutex_unlock(&c->mu);
                if (usable) s = c;
                break;
            }
        if (s) {
            sb = attach_sub(s, fd, sid);
            pthread_mutex_unlock(&reg_mu);
            break;
        }
        int slot = -1;
        for (int i = 0; i < MAX_SESSIONS; i++) if (!sessions[i]) { slot = i; break; }
        if (slot >= 0) {
            s = calloc(1, sizeof *s);
            if (!s) { pthread_mutex_unlock(&reg_mu); break; }
            s->freq = freq; s->bw = bw; s->index = slot + 2; s->state = 1;
            pthread_mutex_init(&s->mu, NULL);
            sessions[slot] = s;
            pthread_create(&s->th, NULL, session_thread, s);
            sb = attach_sub(s, fd, sid);
            pthread_mutex_unlock(&reg_mu);
            break;
        }
        /* Every slot is taken. A warm session is holding a tuner for nobody, so
         * it gives way to a live request instead of the request being refused;
         * the longest-idle warm session goes first. A session with a viewer is
         * never a candidate. */
        struct session *victim = NULL;
        long long vidle = 0;
        for (int i = 0; i < MAX_SESSIONS; i++) {
            struct session *c = sessions[i];
            if (!c) continue;
            pthread_mutex_lock(&c->mu);
            int can = c->refs == 0 && !c->stop && c->idle_since != 0;
            long long idle = c->idle_since;
            pthread_mutex_unlock(&c->mu);
            if (can && (!victim || idle < vidle)) { victim = c; vidle = idle; }
        }
        if (victim) {
            session_close_locked(victim, "evicted", now_ms() - vidle);
            pthread_mutex_unlock(&reg_mu);
            usleep(20000);
            continue;
        }
        pthread_mutex_unlock(&reg_mu);
        usleep(50000);
    }
    if (!sb) {
        const char *msg = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 12\r\n\r\nall busy\n\n";
        send(fd, msg, strlen(msg), MSG_NOSIGNAL);
        close(fd);
        return;
    }
    pthread_join(sb->th, NULL);          /* this thread is the subscriber's */
    pthread_mutex_lock(&s->mu);
    sb->live = 0;
    for (int k = 0; k < s->nsubs; k++) if (s->subs[k] == sb) {
        for (int j = k; j + 1 < s->nsubs; j++) s->subs[j] = s->subs[j + 1];
        s->nsubs--;
        break;
    }
    s->refs--;
    int last = (s->refs <= 0);
    /* Warm hold owns the stop decision now: a session that just lost its last
     * viewer stays tuned, so setting stop here would kill the thing we are
     * trying to keep. */
    if (last && warm_secs <= 0) s->stop = 1;
    pthread_mutex_unlock(&s->mu);
    close(fd);
    free(sb->ring); free(sb);

    /* Releasing the last viewer normally releases the tuner: stop the pump,
     * drop the session from the registry and free the slot so another
     * frequency can tune. Without this the slots fill with dead sessions and
     * later tunes get 503. With a warm hold the tuner is kept instead, and the
     * session is closed later by its timer (or evicted by a request that needs
     * the slot). */
    if (last) {
        if (warm_secs > 0) {
            pthread_mutex_lock(&reg_mu);
            pthread_mutex_lock(&s->mu);
            int warmable = s->refs == 0 && s->state == 2 && !s->stop;
            if (warmable) {
                s->idle_since = now_ms();
                int gen = ++s->warm_gen;
                unsigned freq = s->freq;
                pthread_mutex_unlock(&s->mu);
                pthread_mutex_unlock(&reg_mu);
                fprintf(stderr, "SESSION_WARM freq=%u warm_s=%d\n", freq, warm_secs);
                warm_arm(s, gen);
                return;
            }
            pthread_mutex_unlock(&s->mu);
            pthread_mutex_unlock(&reg_mu);
        }
        /* Take the session out of the registry before it stops: a request that
         * arrives in this window must not attach to a session whose pump is
         * already shutting down, which used to hand that client an immediate EOF
         * ("0 bytes in 2ms") while another request freed the same struct.
         * session_close_locked re-checks the refcount, so a viewer that arrived
         * between the decrement and here keeps the session alive. */
        pthread_mutex_lock(&reg_mu);
        session_close_locked(s, NULL, 0);
        pthread_mutex_unlock(&reg_mu);
    }
}

static int serve(unsigned port) {
    if (!vendor_ready) { fprintf(stderr, "vendor libraries not loaded\n"); return 1; }
    int rc = V.init();
    if (rc) { fprintf(stderr, "DTV_frontend_init %d\n", rc); return 1; }
    /* On the gen2 SDK, libzebra's DTV_frontend_init opens a parser band for
     * each tuner and stores it at module+0x2c, but then calls
     * DTV_frontend_ConnectParserBand with a null handle, which overwrites that
     * slot with NULL (the gen3 call path passes the opened band straight in).
     * Open one parser band per tuner ourselves and connect it so the module
     * keeps a usable handle for NEXUS_PidChannel_Open. */
#ifdef HDFR_TARGET_M605T
    {
        void *(*pbo)(unsigned) = NULL;
        *(void **)(&pbo) = sym("NEXUS_ParserBand_Open");
        if (pbo) {
            /* Session slots are modules 2..HDPUMP_TUNERS (module 1 stays with
             * the vendor live view), so only those need a parser band here. */
            for (int mi = 2; mi <= HDPUMP_TUNERS; mi++) {
                unsigned *mod = V.module(mi);
                if (!mod) continue;
                if (!mod[FE_PARSER / 4]) {
                    void *h = pbo(0xfefefefeU);
                    int cr = h ? V.connect(mod, h) : -1;
                    fprintf(stderr, "PARSER_FIX module=%d handle=%p connect=%d\n", mi, h, cr);
                }
            }
        }
    }
#endif
    signal(SIGPIPE, SIG_IGN);

    int l = socket(AF_INET, SOCK_STREAM, 0);
    int yes = 1;
    setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
    struct sockaddr_in a;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons((unsigned short)port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(l, (void *)&a, sizeof a) || listen(l, 16)) { perror("bind"); return 1; }
    fprintf(stderr, "HDPUMP_READY http=127.0.0.1:%u warm_s=%d\n", port, warm_secs);
    for (;;) {
        int fd = accept(l, NULL, NULL);
        if (fd < 0) continue;
        pthread_t t;
        pthread_create(&t, NULL, client_tramp, (void *)(intptr_t)fd);
        pthread_detach(t);
    }
}

int main(int argc, char **argv) {
    printf("hdpump %s (%s)\n", HDPUMP_VERSION, HDPUMP_TARGET);
    printf("ABI  join=%d alloc=%d alloc_results=%d connect=%d frontend_acquire=%d "
           "frontend_caps=%d\n",
           ABI_NXCLIENT_JOIN, ABI_NXCLIENT_ALLOC, ABI_NXCLIENT_ALLOC_RESULTS,
           ABI_NXCLIENT_CONNECT, ABI_FRONTEND_ACQUIRE, ABI_FRONTEND_CAPABILITIES);
    const char *mode = argc > 1 ? argv[1] : "--version";
    if (!strcmp(mode, "--version"))
        return 0;
    if (strcmp(mode, "--symbols") && strcmp(mode, "--probe-frontends") &&
        strcmp(mode, "--tuner-probe") && strcmp(mode, "--capture") &&
        strcmp(mode, "--signal") && strcmp(mode, "--serve")) {
        fprintf(stderr, "usage: hdpump [--version|--symbols|--probe-frontends"
                        "|--tuner-probe [freq_khz [bw_mhz [index]]]"
                        "|--capture freq_khz bw_mhz seconds outfile [index]"
                        "|--signal freq_khz bw_mhz index seconds shape"
                        "|--serve [port] [--warm secs]\n");
        return 64;
    }

    /* Order matters: libadpcm -> libsrai resolves NEXUS_Memory_Free out of
     * libnexus, so the client libraries must be global before the codecs and
     * the tuner library. On the gen2 M605T all three live in /home/hybroad/lib
     * and there is no libadpcm; open libnexus first because libnxclient's
     * DT_NEEDED is libnexus.so. */
#ifdef HDFR_TARGET_M605T
    open_global("/home/hybroad/lib/libnexus.so");
    open_global("/home/hybroad/lib/libnxclient.so");
#else
    open_global("/usr/local/lib/libnxclient.so");
    open_global("/usr/local/lib/libnexus.so");
#endif
    preload_globals();
    open_global("/home/hybroad/lib/libzebra.so");
    if (failures) { printf("\nHDPUMP_LOAD_RESULT FAIL (libraries)\n"); return 1; }

    if (!strcmp(mode, "--signal")) {
        if (argc < 7) {
            fprintf(stderr, "--signal freq_khz bw_mhz index seconds shape\n");
            return 64;
        }
        unsigned freq = (unsigned)strtoul(argv[2], NULL, 10);
        unsigned bw   = (unsigned)strtoul(argv[3], NULL, 10);
        int index     = (int)strtol(argv[4], NULL, 10);
        unsigned secs = (unsigned)strtoul(argv[5], NULL, 10);
        int shape     = (int)strtol(argv[6], NULL, 10);
        int jr = nx_join("hdpump-signal");
        printf("NXCLIENT_JOIN %s (status=%d)\n", jr ? "FAILED" : "OK", jr);
        if (jr) return 3;
        int rc4 = signal_probe(freq, bw, index, secs, shape);
        fflush(NULL);
        return rc4;
    }

    if (!strcmp(mode, "--serve")) {
        unsigned port = argc > 2 ? (unsigned)strtoul(argv[2], NULL, 10) : 9990;
        /* --warm <secs>: hold a multiplex for this long after its last viewer.
         * Anything after the port is scanned, so the flag order does not
         * matter and a missing flag means off. */
        for (int i = 2; i + 1 < argc; i++) {
            if (strcmp(argv[i], "--warm")) continue;
            long w = strtol(argv[i + 1], NULL, 10);
            if (w > 0) warm_secs = (int)(w > 3600 ? 3600 : w);
        }
        if (resolve_vendor()) { fprintf(stderr, "vendor symbols missing\n"); return 21; }
        /* The NxClient must be joined before the frontend/i2c ABI checks run,
         * otherwise nexus_i2c_abiverify_client aborts inside DTV_frontend_init. */
        int jr = nx_join("hdpump-serve");
        fprintf(stderr, "NXCLIENT_JOIN %s (status=%d)\n", jr ? "FAILED" : "OK", jr);
        if (jr) return 3;
        return serve(port);
    }

    if (!strcmp(mode, "--capture")) {
        if (argc < 6) { fprintf(stderr, "--capture freq_khz bw_mhz seconds outfile [index]\n"); return 64; }
        unsigned freq = (unsigned)strtoul(argv[2], NULL, 10);
        unsigned bw   = (unsigned)strtoul(argv[3], NULL, 10);
        unsigned secs = (unsigned)strtoul(argv[4], NULL, 10);
        int index     = argc > 6 ? (int)strtol(argv[6], NULL, 10) : 2;
        int jr = nx_join("hdpump-capture");
        printf("NXCLIENT_JOIN %s (status=%d)\n", jr ? "FAILED" : "OK", jr);
        int rc3 = capture(freq, bw, secs, index, argv[5]);
        fflush(NULL);
        return rc3;
    }

    if (!strcmp(mode, "--tuner-probe")) {
        unsigned freq = argc > 2 ? (unsigned)strtoul(argv[2], NULL, 10) : 0;
        unsigned bw   = argc > 3 ? (unsigned)strtoul(argv[3], NULL, 10) : 7;
        int index     = argc > 4 ? (int)strtol(argv[4], NULL, 10) : 2;
        int jr = nx_join("hdpump-tuner");
        printf("NXCLIENT_JOIN %s (status=%d)\n", jr ? "FAILED" : "OK", jr);
        int rc2 = tuner_probe(freq, bw, index);
        fflush(NULL);
        return rc2;
    }

    if (!strcmp(mode, "--probe-frontends")) {
        int rc = nx_join("hdpump");
        if (rc) { printf("NXCLIENT_JOIN_FAILED STATUS=%d\n", rc); fflush(NULL); return rc; }
        printf("NXCLIENT_JOIN OK\n");
        rc = probe_frontends();
        void (*uninit)(void) = NULL;
        *(void **)(&uninit) = dlsym(RTLD_DEFAULT, "NxClient_Uninit");
        if (uninit) { alarm(10); uninit(); alarm(0); }
        printf("HDPUMP_R1_RESULT %s\n", rc ? "FAIL" : "PASS");
        fflush(NULL);
        return rc;
    }

    check(client_syms, "client/recpump");
    check(tuner_syms, "tuner (libzebra)");

    printf("\nHDPUMP_R0_RESULT %s\n", failures ? "FAIL" : "PASS");
    fflush(NULL);
    return failures ? 1 : 0;
}

/* No Debian crt files: enter the vendor libc start-up path directly.
 *
 * M616T (ARM): r0 holds rtld_fini from the loader; call glibc __libc_start_main.
 * M605T (MIPS o32/uClibc): uClibc's crt1 sets up the o32 argument block for
 * __uClibc_main(main, argc, argv, init, fini, rtld_fini, stack_end). */
#ifndef HDFR_TARGET_M605T
__asm__(".text\n.global _start\n.type _start,%function\n_start:\n"
        "  mov fp, #0\n  mov lr, #0\n  pop {r1}\n  mov r2, sp\n"
        "  push {r2}\n  push {r0}\n  mov ip, #0\n  push {ip}\n"
        "  mov r3, #0\n  ldr r0, =main\n  bl __libc_start_main\n  b .\n  .ltorg\n");
#else
__asm__(
    ".text\n"
    ".globl _start\n"
    ".type _start,@function\n"
    ".weak _init\n"
    ".weak _fini\n"
    "_start:\n"
    "  move $31, $0\n"
    "  lui $28, %hi(_gp)\n"
    "  addiu $28, $28, %lo(_gp)\n"
    "  la $4, main\n"
    "  lw $5, 0($29)\n"
    "  addiu $6, $29, 4\n"
    "  li $8, -8\n"
    "  and $29, $29, $8\n"
    "  addiu $29, $29, -32\n"
    "  la $7, _init\n"
    "  la $8, _fini\n"
    "  sw $8, 16($29)\n"
    "  sw $2, 20($29)\n"
    "  sw $29, 24($29)\n"
    "  jal __uClibc_main\n"
    "  nop\n"
    "1: b 1b\n"
    "  nop\n"
    ".size _start, .-_start\n");
#endif
