# Example

User, with no `ask_user`: "Customers want to export the invoices list as CSV."

1. Search for existing work, read the architecture and run baseline checks. No export exists; the baseline is green.
2. Tell the user the goal and checks. Choose UTF-8 with BOM so Excel can read accents.
3. Create tasks for the endpoint and button. Both use the fixed contract `GET /invoices/export.csv?status=`, so neither depends on the other.
4. Build both, moving each through In progress and Review. Run build, typecheck and tests on the combined result.
5. Check the download, rows, accents and filter in the app. A name like `Smith, Jo` breaks the columns: reopen the endpoint task, quote the field, add a test and repeat the checks.
6. Set both tasks Done after verification; record the decision and check report, update the docs and report the outcome.
