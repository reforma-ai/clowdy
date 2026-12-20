# Example

User, with no `ask_user`: "Customers want to export the invoices list as CSV."

1. Search for existing work, read the architecture, run baseline checks. No export exists; the baseline is green.
2. Tell the user the goal and checks. Choose UTF-8 with BOM so Excel reads accents.
3. Save the plan and link the feature task and its two child tasks for the endpoint and button to the chat. Put all three keys in the plan and reference the plan from each task. Both stages use the fixed contract `GET /invoices/export.csv?status=`, so neither depends on the other.
4. Build both, moving each through In progress and Review. Run build, typecheck and tests on the combined result.
5. Check download, rows, accents and filter in the app. A name like `Smith, Jo` breaks the columns: reopen the endpoint task, quote the field, add a test, repeat the checks.
6. Set the stages and then the feature Done after verification. Record the decision and check results, update the plan, and report the outcome with the task keys.
