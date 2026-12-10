#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int count, char **arguments) {
  if (count == 2 && strcmp(arguments[1], "--version") == 0) {
    puts("2.1.331 (Claude Code)");
    return 0;
  }
  if (count == 6 && strcmp(arguments[1], "--settings") == 0 && strcmp(arguments[3], "auth") == 0 &&
      strcmp(arguments[4], "status") == 0 && strcmp(arguments[5], "--json") == 0) {
    const char *home = getenv("CLAUDE_CONFIG_DIR");
    const char *key = getenv("ANTHROPIC_API_KEY");
    if (!home || !key) return 2;
    printf("{\"loggedIn\":true,\"authMethod\":\"api_key\",\"apiKeySource\":\"ANTHROPIC_API_KEY\",\"apiProvider\":\"firstParty\",\"configDirectory\":\"%s\"}\n", home);
    return 0;
  }
  return 3;
}
