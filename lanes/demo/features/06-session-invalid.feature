Feature: Mid-journey "Session Invalid" recovery

  Scenario: The server kills my session mid-journey and the journey still completes
    When I open the portal
    Then I see the welcome message
    When the server revokes my session
    And I go to orders
    Then the order list loads
    And the session expired via "dialog"
    And the session was relogged in
    When I filter orders by status "Pending"
    Then every visible order has status "Pending"
