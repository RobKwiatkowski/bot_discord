# Komendy moderacyjne

Każda komenda wymaga użytkownika i powodu. Odpowiedź widzi tylko wykonujący.

| Komenda | Czas | Dostęp |
| --- | --- | --- |
| `/wycisz uzytkownik:@nick minuty:15 powod:...` | Całkowita liczba od 5 do 60 minut | Moderator i administrator |
| `/przerwa uzytkownik:@nick czas:... powod:...` | 1, 2, 3, 4, 5, 6 godzin, 24 godziny lub 3–7 dni | Moderator i administrator |
| `/banczasowy uzytkownik:@nick dni:7 powod:...` | Całkowita liczba od 7 do 30 dni | Administrator |
| `/banuj uzytkownik:@nick powod:...` | Bezterminowo | Administrator |
| `/wykop uzytkownik:@nick powod:...` | Jednorazowe wyrzucenie | Administrator |

Wyciszenie wyłącza mikrofon na kanałach głosowych. Użytkownik musi być połączony
podczas nakładania tej kary. Nie blokuje pisania. Przerwa jest natywnym timeoutem
Discorda i blokuje komunikację, w tym dołączanie do kanałów głosowych.

## Uruchomienie i dostęp

Komendy zarejestrują się podczas kolejnego uruchomienia bota. Nie trzeba uruchamiać
osobnego skryptu rejestracji. Wymagane są uprawnienia bota: Mute Members,
Moderate Members, Ban Members i Kick Members. Rola bota musi być wyżej od ról
osób, wobec których wykonuje kary. Do wyciszania potrzebuje także dostępu
do danego kanału głosowego i uprawnienia Mute Members na tym kanale.

Kod uznaje role z ADMIN_ROLE_IDS oraz uprawnienie Administrator za administrację.
Moderację rozpoznaje po MODERATOR_ROLE_ID. Użytkownik z samym uprawnieniem
Moderate Members, bez odpowiedniej roli, nie uzyska dostępu do wykonania komendy.

W Discordzie, w Ustawienia serwera → Integracje → bot → Komendy, udostępnij
wycisz i przerwa roli moderatorów oraz role administratorów. Pozostałe trzy
komendy udostępnij wyłącznie administratorom. Jest to potrzebne dla ról, które
nie mają domyślnych uprawnień Moderate Members lub Administrator. Niezależnie
od ustawień widoczności kod sprawdza role ponownie podczas wykonania.

## Zakończenie kar

Przerwę kończy Discord, również gdy bot jest wyłączony. Wyciszenia i bany czasowe
są zapisywane atomowo w moderation_penalties.json w DATA_DIR. Bot sprawdza terminy
co 15 sekund i po uruchomieniu. Po awarii lub wyłączeniu kończy zaległe kary
po odzyskaniu połączenia. Nie zdejmie bana, którego powód został zastąpiony
innym banem. Błędy API przy zdejmowaniu kary są zapisywane w logu i ponawiane.

Jeżeli wyciszony użytkownik jest rozłączony w chwili upływu terminu, bot zdejmie
wyciszenie po jego ponownym połączeniu z kanałem głosowym. Nie nakładaj dodatkowego
ręcznego wyciszenia na aktywne wyciszenie czasowe: Discord przechowuje pojedynczą
flagę wyciszenia, więc bot nie odróżni obu kar i zdejmie ją po zapisanym terminie.

Nie usuwaj pliku moderation_penalties.json podczas aktywnych kar. Nie uruchamiaj
dwóch instancji bota korzystających równocześnie z tego samego pliku.

Testy lokalne: `node --test tests/moderation.test.js`.
