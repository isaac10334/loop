// One request per boot. No command interpreter, ambient environment or host mounts.
#include <lua5.4/lauxlib.h>
#include <lua5.4/lua.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static void ready(void) {
    struct termios tty;
    if (tcgetattr(STDIN_FILENO, &tty) < 0) _exit(1);
    cfmakeraw(&tty);
    if (tcsetattr(STDIN_FILENO, TCSANOW, &tty) < 0) _exit(1);
    puts("READY");
    fflush(stdout);
}

static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
static char line[23040], source[16385];

static size_t decode(const char *text) {
    unsigned acc = 0, bits = 0;
    size_t n = 0;
    while (*text && *text != '=') {
        const char *digit = strchr(alphabet, *text++);
        if (!digit) return 0;
        acc = (acc << 6) | (unsigned)(digit - alphabet);
        bits += 6;
        if (bits >= 8) {
            if (n == sizeof(source) - 1) return 0;
            bits -= 8;
            source[n++] = acc >> bits;
        }
    }
    return n;
}

static void reply(const char *kind, const void *bytes, size_t length) {
    const unsigned char *data = bytes;
    fputs(kind, stdout);
    for (size_t i = 0; i < length; i += 3) {
        unsigned word = data[i] << 16;
        if (i + 1 < length) word |= data[i + 1] << 8;
        if (i + 2 < length) word |= data[i + 2];
        putchar(alphabet[word >> 18]);
        putchar(alphabet[(word >> 12) & 63]);
        putchar(i + 1 < length ? alphabet[(word >> 6) & 63] : '=');
        putchar(i + 2 < length ? alphabet[word & 63] : '=');
    }
    putchar('\n');
    fflush(stdout);
    // PID 1 cannot exit. The host destroys this VM after its only reply.
    for (;;) pause();
}

static void fail(const char *message) {
    if (!message || !*message) message = "Guest failure.";
    reply("ERR ", message, strnlen(message, 2048));
}

static void execute(int dc) {
    pid_t child = fork();
    if (child < 0) fail("Could not start tool.");
    if (!child) {
        close(STDIN_FILENO);
        if (!freopen("diagnostic", "w", stderr) || !freopen("output", "w", stdout)) _exit(1);
        if (dc) execl("/dc", "dc", "main.dc", (char *)NULL);
        else execl("/wat2wasm", "wat2wasm", "main.wat", "-o", "core.wasm", (char *)NULL);
        _exit(1);
    }
    int status;
    if (waitpid(child, &status, 0) != child) fail("Lost tool.");
    FILE *file = fopen("diagnostic", "rb");
    char diagnostic[2048];
    size_t n = file ? fread(diagnostic, 1, sizeof(diagnostic), file) : 0;
    if (n) reply("ERR ", diagnostic, n);
    if (!WIFEXITED(status) || WEXITSTATUS(status)) fail("Guest tool failed.");
}

static void compile(size_t length) {
    FILE *file = fopen("main.wat", "wb");
    if (!file || fwrite(source, 1, length, file) != length || fclose(file)) fail("Input failed.");
    execute(0);
    file = fopen("core.wasm", "rb");
    static unsigned char result[65537];
    size_t n = file ? fread(result, 1, sizeof(result), file) : 0;
    if (!n || ferror(file) || n == sizeof(result)) fail("Invalid compiler output.");
    reply("OK ", result, n);
}

static int inputs[64], count;
static char output[800] = "[";
static size_t pos = 1;

static void append(long long value) {
    if ((int)value != value) fail("Expected a signed 32-bit result.");
    pos += snprintf(output + pos, sizeof(output) - pos, "%s%d", pos > 1 ? "," : "", (int)value);
}

static void run_dc(void) {
    // Admit only integer literals and binary arithmetic. In particular the draft
    // cannot terminate the fixed macro, execute commands, print or read input.
    FILE *file = fopen("main.dc", "w");
    if (!file) fail("Cannot open input.");
    fputc('[', file);
    int depth = 1;
    const char *space = " \r\n\t";
    for (char *token = strtok(source, space); token; token = strtok(NULL, space)) {
        size_t len = strlen(token);
        if (len <= 9 && strspn(token, "0123456789") == len) depth++;
        else if (len == 1 && strchr("+-*/%", *token) && depth >= 2) depth--;
        else fail("Use unsigned integers up to 9 digits and + - * / % with space-separated operands.");
        fprintf(file, "%s ", token);
    }
    if (depth != 1) fail("Leave exactly one number on the stack.");
    fputs("]sA\n", file);
    for (int i = 0; i < count; i++) {
        long long x = inputs[i];
        fprintf(file, "%s%lld lAx p c\n", x < 0 ? "_" : "", x < 0 ? -x : x);
    }
    if (fclose(file)) fail("Input failed.");
    execute(1);
    file = fopen("output", "r");
    if (!file) fail("No output.");
    char result[16];
    for (int i = 0; i < count; i++) {
        if (!fgets(result, sizeof(result), file)) fail("Missing dc output.");
        char *end;
        long long value = strtoll(result, &end, 10);
        if (end == result || *end != '\n') fail("Expected a signed 32-bit result.");
        append(value);
    }
    if (fgetc(file) != EOF) fail("Unexpected dc output.");
}

// Opening Lua's complete math library would also initialize its random generator.
// Bind only pure numeric operations. Nothing loads the base library or a module.
static int absolute(lua_State *state) {
    if (lua_isinteger(state, 1)) {
        lua_Integer x = lua_tointeger(state, 1);
        lua_pushinteger(state, x < 0 ? (lua_Integer)(0 - (lua_Unsigned)x) : x);
    } else lua_pushnumber(state, fabs(luaL_checknumber(state, 1)));
    return 1;
}

static int extreme(lua_State *state, int maximum) {
    int best = 1;
    luaL_checktype(state, 1, LUA_TNUMBER);
    for (int i = 2; i <= lua_gettop(state); i++) {
        luaL_checktype(state, i, LUA_TNUMBER);
        if (maximum ? lua_compare(state, best, i, LUA_OPLT) : lua_compare(state, i, best, LUA_OPLT))
            best = i;
    }
    lua_pushvalue(state, best);
    return 1;
}

static int minimum(lua_State *state) { return extreme(state, 0); }
static int maximum(lua_State *state) { return extreme(state, 1); }

static int rounded(lua_State *state, int up) {
    if (lua_isinteger(state, 1)) lua_pushvalue(state, 1);
    else {
        lua_Number x = luaL_checknumber(state, 1);
        lua_Number result = up ? ceil(x) : floor(x);
        lua_Integer integer;
        if (lua_numbertointeger(result, &integer)) lua_pushinteger(state, integer);
        else lua_pushnumber(state, result);
    }
    return 1;
}

static int round_up(lua_State *state) { return rounded(state, 1); }
static int round_down(lua_State *state) { return rounded(state, 0); }
static int square_root(lua_State *state) {
    lua_pushnumber(state, sqrt(luaL_checknumber(state, 1)));
    return 1;
}

static void run_lua(size_t length) {
    static const luaL_Reg math[] = {
        {"abs", absolute}, {"min", minimum}, {"max", maximum}, {"floor", round_down},
        {"ceil", round_up}, {"sqrt", square_root}, {NULL, NULL}
    };
    lua_State *state = luaL_newstate();
    if (!state) fail("Lua memory exhausted.");
    luaL_newlib(state, math);
    lua_setglobal(state, "math");
    if (luaL_loadbufferx(state, source, length, "@main.lua", "t") || lua_pcall(state, 0, 0, 0))
        fail(lua_tostring(state, -1));
    for (int i = 0; i < count; i++) {
        if (lua_getglobal(state, "transform") != LUA_TFUNCTION) fail("Define function transform(x).");
        lua_pushinteger(state, inputs[i]);
        if (lua_pcall(state, 1, 1, 0)) fail(lua_tostring(state, -1));
        int valid;
        lua_Integer value = lua_tointegerx(state, -1, &valid);
        if (!valid || lua_type(state, -1) != LUA_TNUMBER || (int)value != value)
            fail("Expected a signed 32-bit result.");
        lua_pop(state, 1);
        append(value);
    }
}

int main(void) {
    struct rlimit address = { 64 << 20, 64 << 20 }, file = { 65536, 65536 };
    if (setrlimit(RLIMIT_AS, &address) || setrlimit(RLIMIT_FSIZE, &file)) fail("Limits unavailable.");
    ready();
    if (!fgets(line, sizeof(line), stdin) || !strchr(line, '\n')) fail("Invalid request.");
    char *language = strtok(line, " "), *expected = strtok(NULL, " "), *encoded = strtok(NULL, " \n");
    size_t length = encoded ? decode(encoded) : 0;
    if (!length || length != strtoul(expected, NULL, 10) || memchr(source, 0, length))
        fail("Missing or truncated source.");
    if (!strcmp(language, "WAT")) compile(length);
    for (char *arg = strtok(NULL, ",\n"); arg; arg = strtok(NULL, ",\n")) {
        if (count == 64) fail("Too many inputs.");
        char *end;
        long long x = strtoll(arg, &end, 10);
        if (*end || (int)x != x) fail("Invalid input.");
        inputs[count++] = x;
    }
    if (!count) fail("No test vectors.");
    if (!strcmp(language, "LUA")) run_lua(length);
    else if (!strcmp(language, "DC")) run_dc();
    else fail("Unsupported language.");
    output[pos++] = ']';
    reply("OK ", output, pos);
}
