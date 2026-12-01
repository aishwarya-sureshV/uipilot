Feature: Session keepalive

  Scenario: Keepalive detects a dead session and the next action reloggs transparently
    Given the server revokes my session
    When the keepalive check runs
    Then the session was flagged expired by keepalive
    When I open the portal
    Then I see the welcome message
    And the session was relogged in
