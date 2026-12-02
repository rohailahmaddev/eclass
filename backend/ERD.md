```mermaid
erDiagram

        Role {
            ADMIN ADMIN
TEACHER TEACHER
STUDENT STUDENT
        }
    


        UserStatus {
            active active
suspended suspended
disabled disabled
        }
    


        AuthTokenType {
            email_verification email_verification
password_reset password_reset
        }
    


        SessionStatus {
            scheduled scheduled
live live
ended ended
        }
    


        EnrollmentStatus {
            active active
suspended suspended
removed removed
        }
    


        ClassroomMemberRole {
            student student
host host
manager manager
        }
    


        ParticipantRole {
            teacher teacher
host host
manager manager
student student
        }
    


        SessionEndReason {
            host_ended host_ended
all_left all_left
system system
        }
    


        InvitationStatus {
            pending pending
accepted accepted
revoked revoked
        }
    


        IdempotencyStatus {
            IN_PROGRESS IN_PROGRESS
COMPLETED COMPLETED
        }
    
  "users" {
    String id "🗝️"
    String email 
    String password_hash 
    String full_name 
    Role role 
    UserStatus status 
    DateTime email_verified_at "❓"
    String avatar_url "❓"
    Int failed_login_attempts 
    DateTime locked_until "❓"
    DateTime last_login_at "❓"
    DateTime created_at 
    DateTime updated_at 
    DateTime deleted_at "❓"
    }
  

  "refresh_sessions" {
    String id "🗝️"
    String user_id 
    String family_id 
    String token_hash 
    String user_agent "❓"
    String ip_address "❓"
    DateTime expires_at 
    DateTime revoked_at "❓"
    DateTime created_at 
    }
  

  "auth_tokens" {
    String id "🗝️"
    String user_id 
    AuthTokenType type 
    String token_hash 
    DateTime expires_at 
    DateTime created_at 
    }
  

  "classrooms" {
    String id "🗝️"
    String owner_id 
    String title 
    String description "❓"
    String schedule_info "❓"
    DateTime created_at 
    DateTime updated_at 
    DateTime deleted_at "❓"
    }
  

  "classroom_invitations" {
    String id "🗝️"
    String classroom_id 
    String email 
    InvitationStatus status 
    String token_hash 
    String invited_by_id 
    String accepted_by_id "❓"
    DateTime accepted_at "❓"
    DateTime expires_at "❓"
    DateTime created_at 
    DateTime updated_at 
    }
  

  "enrollments" {
    String id "🗝️"
    String classroom_id 
    String student_id 
    ClassroomMemberRole role 
    EnrollmentStatus status 
    DateTime enrolled_at 
    DateTime updated_at 
    DateTime removed_at "❓"
    String role_changed_by_id "❓"
    DateTime role_changed_at "❓"
    }
  

  "live_sessions" {
    String id "🗝️"
    String classroom_id 
    String title "❓"
    SessionStatus status 
    DateTime scheduled_start "❓"
    DateTime started_at "❓"
    DateTime ended_at "❓"
    String started_by_id "❓"
    String ended_by_id "❓"
    SessionEndReason end_reason "❓"
    DateTime created_at 
    DateTime updated_at 
    }
  

  "live_session_participants" {
    String id "🗝️"
    String session_id 
    String user_id 
    ParticipantRole role_at_join 
    DateTime joined_at 
    DateTime last_seen_at "❓"
    DateTime left_at "❓"
    }
  

  "IdempotencyKey" {
    String id "🗝️"
    String key 
    String userId 
    String method 
    String path 
    String requestHash 
    IdempotencyStatus status 
    Int responseCode "❓"
    Json responseBody "❓"
    DateTime lockedAt 
    DateTime createdAt 
    DateTime completedAt "❓"
    DateTime expiresAt 
    }
  
    "users" |o--|| "Role" : "enum:role"
    "users" |o--|| "UserStatus" : "enum:status"
    "refresh_sessions" }o--|| "users" : "user"
    "auth_tokens" |o--|| "AuthTokenType" : "enum:type"
    "auth_tokens" }o--|| "users" : "user"
    "classrooms" }o--|| "users" : "owner"
    "classroom_invitations" |o--|| "InvitationStatus" : "enum:status"
    "classroom_invitations" }o--|| "classrooms" : "classroom"
    "classroom_invitations" }o--|| "users" : "invitedBy"
    "classroom_invitations" }o--|o "users" : "acceptedBy"
    "enrollments" |o--|| "ClassroomMemberRole" : "enum:role"
    "enrollments" |o--|| "EnrollmentStatus" : "enum:status"
    "enrollments" }o--|| "classrooms" : "classroom"
    "enrollments" }o--|| "users" : "student"
    "enrollments" }o--|o "users" : "roleChangedBy"
    "live_sessions" |o--|| "SessionStatus" : "enum:status"
    "live_sessions" |o--|o "SessionEndReason" : "enum:end_reason"
    "live_sessions" }o--|| "classrooms" : "classroom"
    "live_sessions" }o--|o "users" : "startedBy"
    "live_sessions" }o--|o "users" : "endedBy"
    "live_session_participants" |o--|| "ParticipantRole" : "enum:role_at_join"
    "live_session_participants" }o--|| "live_sessions" : "session"
    "live_session_participants" }o--|| "users" : "user"
    "IdempotencyKey" |o--|| "IdempotencyStatus" : "enum:status"
```
