# Event Schema (canonical)

See `collector/event_models.py` for the Pydantic source of truth.

## Minimal required fields

| Field | Type | Required |
|-------|------|----------|
| event_type | string (enum) | yes |
| timestamp | ISO-8601 | yes |
| source | string | yes |
| severity | enum | recommended |
| module | string | recommended |
| task_id | string | recommended for task events |
| trace_id | string | recommended |
| main_commit | string | recommended |

## Task status values

`success` | `partial` | `failed` | `blocked`

## Reason categories

`missing_capability`, `missing_tool`, `missing_integration`, `missing_permission`,
`missing_data`, `insufficient_context`, `model_limitation`, `architecture_limitation`,
`execution_failure`, `external_service_failure`, `user_confirmation_required`,
`policy_restriction`, `unknown`
