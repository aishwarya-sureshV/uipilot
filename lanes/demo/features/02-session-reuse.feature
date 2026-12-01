Feature: Banked sessions are reused across scenarios

  Scenario: A later journey reuses the banked session
    When I open the portal
    Then I see the welcome message
    And the session was reused without logging in
