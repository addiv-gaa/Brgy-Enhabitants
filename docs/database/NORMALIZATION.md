# Database normalization

The diagram is in [normalized-erd.drawio](normalized-erd.drawio) (editable) and [normalized-erd.pdf](normalized-erd.pdf). It has three pages: two entity relationship diagrams in the original style, and a table page generated from the Django models.

The schema went from 22 to 27 tables. The JSON API keeps its old field names (`purok`, `categories`, `tags`, `committee`, `id_picture`, `is_archived` and so on), so the frontend needed only small edits.

## Rules used

| Form | Rule | Source |
| :--- | :--- | :--- |
| 1NF | Every column holds one value. No lists and no repeated columns. | [IBM](https://www.ibm.com/docs/en/SSEPEK_13.0.0/intro/src/tpc/db2z_normalizationtoavoidredundancy.html), [Microsoft](https://learn.microsoft.com/en-us/office/troubleshoot/access/database-normalization-description) |
| 2NF | Every non-key column depends on the whole key. | IBM, Microsoft |
| 3NF | Non-key columns depend only on the key, not on each other. | IBM, Microsoft |
| BCNF | Everything that determines another column is a candidate key. | [McFadyn, eCampusOntario](https://ecampusontario.pressbooks.pub/relationaldatabasesandmicrosoftaccess365/part/10-normalization/) |
| 4NF | One table does not hold two independent lists about the same thing. | IBM |

The target was 3NF, which Microsoft calls the highest level most applications need. Exceptions are listed below with their reasons.

Every table has a single-column key (`id`), so 2NF problems could only appear in tables with a second, multi-column key, such as the committee memberships. None were found.

## What changed

| # | Before | Problem | After | Form |
| :-- | :--- | :--- | :--- | :--- |
| 1 | `Household.purok` and `Resident.purok` were typed text. The old ERD drew Alley to Household, but no foreign key existed. | Renaming an alley meant rewriting every row. Misspelled alleys were accepted. | `alley_id` foreign keys to `Alley`. | Integrity (the name belongs to Alley) |
| 2 | A resident stored the alley again, even when their household had one. | Resident → household → alley is a transitive dependency. The two could disagree. | The household's alley is used. `Resident.alley_id` is filled only when the household has no alley, or there is no household. | 3NF |
| 3 | `Announcement.categories` was a JSON list. | Several values in one column. | `AnnouncementCategory` and a link table. | 1NF |
| 4 | `Announcement.tags` was comma-separated text. | Several values in one column. | `AnnouncementTag` and a separate link table, because tags and categories are independent lists. | 1NF, 4NF |
| 5 | `DemographicSnapshot.purok_data` was JSON of alley → count. | A table inside a column. | `DemographicSnapshotAlley`, one row per snapshot and alley. | 1NF |
| 6 | `DemographicSnapshot.total_residents` | Equals children + youth + adults + seniors. | Calculated. | 3NF |
| 7 | `Resident.id_picture` and `pending_id_picture` beside `ResidentAttachment`. | The same file was recorded in two places. | Attachments only. The ID picture is the first image attachment. | 3NF |
| 8 | An official's committees were stored three times: text, a many-to-many table, and membership rows. | The copies could disagree. | `OfficialCommitteeMembership` only. | 1NF, 3NF |
| 9 | `is_archived`, `is_cancelled` (announcements) and `is_read` (notifications) beside their timestamps. | The flag only repeats whether the timestamp is set. | Calculated from `archived_at`, `cancelled_at`, `read_at`. | 3NF |
| 10 | Captain and secretary names typed in Barangay Settings and again in Barangay Officials. | A new captain had to be entered twice. | Read from the active official. The Settings page shows the names and links to the officials list. | Redundancy |
| 11 | Three hotline columns in settings. | Repeated columns that duplicate `EmergencyContact`. | Removed. | 1NF |
| 12 | `number_of_puroks`, four unused permit and reservation settings, and three old OTP columns on `UserProfile`. | The first is a count of Alley rows. The rest were unused, or replaced by `EmailOTPChallenge`. | Removed. | Cleanup |

A `CHECK` constraint cannot look at another table, so rule 2 is enforced when a resident or household is saved in Django. Direct SQL updates bypass it.

## Kept on purpose

| Column | Reason |
| :--- | :--- |
| `Resident.pending_updates` (JSON) | A requested edit waiting for approval. It is read and applied as one unit and then cleared. |
| `is_approved`, `is_validated` | Older rows are approved without a date, so the date cannot replace the flag. |
| `is_senior_citizen` | Staff set this tag. Reports count it separately from age 60 and over. |
| `inhabitant_type` | A recorded status change with its own history, not just a calculation from the residency date. |
| The welfare flags | Each is a separate yes/no fact about a resident. |
| `OfficialDocument.is_archived` | There is no archive date to derive it from. |
| `EmailOTPChallenge.target_email` | The address the code was sent to, which may differ from the account's current address. |
| Male and female counts in snapshots | A second breakdown of the same people. Residents with no recorded sex mean it may not equal the total. |
| `Event.tags` | The name is plural, but it holds one choice. |

## Corrections to the old ERD

- `location` was attached to `purok`. It belongs to Household.
- Read Announcement was missing `user_id`.
- Official Committee Membership was missing `reports_to`.
- A resident record does not need a user account, an audit entry may have no user, and a user may have no profile. These ends are now optional.
- "Audit Log" is drawn as one box, but it is one history table per audited model.

## Upgrading a database that has data

These migrations cannot be reversed. Make a backup first, and try the upgrade on a copy.

```bash
pg_dump -Fc -h localhost -U postgres brgykodb > before_normalization.dump
```

```bash
python manage.py migrate
```

`0062` adds the new tables, `0063` moves the data, and `0064` removes the old columns. Stop the app while they run, and deploy the backend and frontend together.

`0063` prints a `[normalize]` line for each case a person should check:

- A resident's alley differed from their household's. The household's alley is kept.
- A snapshot's age groups did not match its stored total.
- A committee existed only as typed text. It becomes a hidden council tab.
- The captain or secretary in Settings differed from the officials list. The officials list is kept.

Alley names that were not in the alley list are added as inactive alleys, so no resident loses theirs.

## Behavior that changed

- An alley must be in the alley list. The API answers an unknown name with an error instead of saving it.
- The Excel import adds unknown alleys as inactive and lists them in the import result. If a resident's household has an alley, that alley is kept and the row is reported.
- An alley cannot be deleted while a resident, household, snapshot or waiting request uses it. Deactivate it instead.
- To change the captain or secretary shown in the app and on RBI Form C, edit Barangay Officials.

## Checks

`python manage.py test api` runs the original 48 tests plus 13 in `backend/api/test_normalization.py`. The migration was also run on an empty database and on an old-format database filled with conflicting and badly typed data. It has not been run on a copy of the real database, or on a PostgreSQL 14 server (the tests used 15).

**Not carried over:** custom hotline numbers typed in Settings (re-enter them under Emergency Contacts if needed), and the old values of removed columns in the history tables.
