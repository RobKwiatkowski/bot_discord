# Role z reakcji

Liste gier edytuj w `src/reactionRolesConfig.js`: `name` to tekst posta,
`emoji` to zwykle emoji lub `<:nazwa:ID_EMOJI>`, `roleId` to osobne ID roli.
Kolejnosc wpisow jest kolejnoscia w tresci posta. `separator: true` dodaje
pusta linie przed wpisem. Kazda aktywna gra musi miec poprawne `roleId`.

Po wgraniu plikow zrestartuj bota, aby zaladowal konfiguracje i zarejestrowal
komendy. Administrator uruchamia `/reactionroles update`.
Komenda edytuje istniejaca wiadomosc na skonfigurowanym kanale regulaminu;
nie usuwa reakcji ani rol aktywnych gier. Nowe emoji dodaje na koncu paska
reakcji. Zmiana kolejnosci istniejacych reakcji wymagalaby ich usuniecia,
wiec kolejnosc paska moze byc inna od kolejnosci tekstu.

`retired` zawiera wycofane gry. Aktualizacja odbiera wskazane role wszystkim
obecnym czlonkom, usuwa je z systemu przywracania stalych rol i usuwa reakcje
o wskazanej nazwie emoji. Nie usuwa samej roli z serwera. ID wycofanej roli
musi byc aktualne i rozne od ID aktywnych rol. Nie wpisuj starego ID z innego
serwera. Jesli rola juz nie istnieje, pomin pole `roleId` w wycofanym wpisie:
wtedy usuwana jest tylko reakcja (tak skonfigurowano Blindspot).
Po zakonczonym wycofaniu mozna usunac wpis z `retired`.

Bot potrzebuje zarzadzania rolami, pozycji powyzej obslugiwanych rol,
odczytu kanalu i historii, wysylania wiadomosci i embedow, dodawania reakcji
oraz zarzadzania wiadomosciami do usuniecia reakcji Blindspot. Pobranie
wszystkich czlonkow wymaga wlaczonej intencji Guild Members.
Wlasne emoji sa sprawdzane na skonfigurowanym serwerze przed edycja.

`/reactionroles sync` dopisuje brakujace role dla osob z reakcjami (rowniez
przy ponad 100 reagujacych). Nie odbiera pozostalych rol.
`/reactionroles create` sluzy tylko do odtworzenia usunietego posta;
odmawia, jesli stary nadal istnieje. Nowe ID zapisuje w
`DATA_DIR/reaction_roles.json`, ktory trzeba zachowac w wolumenie danych.

Operacje Discorda nie sa transakcja. Jesli wystapi blad w trakcie aktualizacji,
czesc zmian moze byc wykonana. Po poprawieniu problemu ponow `update`.
